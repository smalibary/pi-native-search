# pi-native-search

[![npm version](https://img.shields.io/npm/v/pi-native-search)](https://www.npmjs.com/package/pi-native-search)
[![license](https://img.shields.io/npm/l/pi-native-search)](LICENSE)

A [pi](https://github.com/badlogic/pi-mono) extension that adds `web_search` and `web_fetch` tools. It uses the active model's native search backend when available, then falls back to DuckDuckGo HTML scraping.

The headline feature: when you're using your **Claude Code subscription via [pi-claude-bridge](https://www.npmjs.com/package/pi-claude-bridge)**, search and fetch are delegated to Claude Code's actual `WebSearch` and `WebFetch` tools — the same ones you get in Zed, Claude Desktop, or the Claude Code CLI. No separate API key required.

Now also supports **Ollama** — if you run models locally via [Ollama](https://ollama.com), search and fetch are routed to Ollama's built-in experimental web search and fetch endpoints. No API key needed — just have Ollama running locally.

## Why

Pi ships with provider plumbing but no built-in search. Most extensions either (a) hard-code DuckDuckGo, or (b) require you to wire up your own paid search API. This extension uses each provider's built-in search when available.

| Provider | Native backend | Auth source |
|---|---|---|
| **claude-bridge** (Claude Code subscription) | Claude Code's `WebSearch` / `WebFetch` (via `@anthropic-ai/claude-agent-sdk`) | Your `claude` CLI login |
| **zai** (GLM) | ZAI MCP `web_search_prime` (included in Coding Plans, *not* the separate paid Web Search API) | `ZAI_API_KEY` |
| **ollama** | Local experimental `/api/experimental/web_search` + `/api/experimental/web_fetch` | Local instance (`OLLAMA_HOST`, may require `ollama signin`) |
| **ollama-cloud** | Cloud `/api/web_search` + `/api/web_fetch` | `OLLAMA_API_KEY` (or auth.json) |
| **anthropic** | `web_search_20250305` server tool | `ANTHROPIC_API_KEY` |
| **google** (Gemini) | `google_search` grounding tool | `GEMINI_API_KEY` |
| **openai** | Responses API `web_search` tool | `OPENAI_API_KEY` |
| **github-copilot** | Copilot Responses API `web_search` tool | GitHub Copilot OAuth in pi |
| **xai** (Grok) | Responses API `web_search` tool | `XAI_API_KEY` |
| Configured `openai-responses` models | Newest GPT Luna model from the active provider | Pi model registry |
| Configured `anthropic-messages` models | Newest Sonnet model, or Haiku if no Sonnet is configured | Pi model registry |
| Other providers without a native route | DuckDuckGo HTML fallback | none |

For GitHub Copilot, the extension selects its newest Responses-capable GPT Luna
model. Search uses your Copilot AIU budget. A failed native request uses DuckDuckGo.

For custom endpoints, Pi's model registry supplies available models, credentials,
headers, and base URLs. The extension selects models from the active provider.
Only `openai-responses` and `anthropic-messages` use this API-family routing.
Other API types keep their existing provider behavior or use DuckDuckGo.

`web_fetch` uses the same routing — `claude-bridge`, `ollama` (local), and `ollama-cloud` have native fetch backends; everything else uses a built-in HTTP fetcher.

## Install

```bash
pi install npm:pi-native-search
```

The extension reads the active model's provider and API type from pi, then picks the matching backend on each call.

## Usage

Once installed, two tools become available to the model:

- `web_search { query }` — searches the web and returns ranked results.
- `web_fetch { url }` — fetches and returns a page's text content (truncated to 50 KB / 2000 lines).

The model decides when to use them; you don't need to do anything else. To configure or inspect the extension, use the `/search` slash command:

```
/search           # open the settings panel (configured providers only)
/search providers # show ALL providers and their capabilities
/search config    # print current config (active provider, native vs. ddg, etc.)
/search on        # enable both tools
/search off       # disable the extension entirely
```

The bottom status bar shows the active backend per call, e.g.:

```
search[search:native:cc-sdk,fetch:cc-sdk]    # claude-bridge route
search[search:native:mcp,fetch]               # ZAI route
search[search:native:ollama,fetch:ollama]      # Ollama (local) route
search[search:native:ollama-cloud,fetch:ollama-cloud]  # Ollama Cloud route
search[search:native:api,fetch]                # API-compatible model route
search[search:ddg,fetch]                      # DDG fallback
```

Configuration persists in `~/.pi/agent/search-config.json`.

## How it works

The dispatcher first checks the active model's API family. It uses the latest matching search model from that provider when available. It then uses an existing provider-specific handler or DuckDuckGo:

```ts
async function doSearch(query, ctx, signal) {
  const model = getApiFamilySearchModel(ctx);
  if (model) return configuredApiSearch(query, model, ctx, signal);

  const provider = ctx.model?.provider;
  if (PROVIDERS[provider]?.nativeSearch) {
    return providerSpecificSearch(query, provider, ctx.model, signal);
  }
  return ddgSearch(query, signal);
}
```

Pi's model registry resolves custom model credentials, headers, and endpoint URLs. A failed native request uses DuckDuckGo without exposing provider response bodies.

### claude-bridge specifics

When the active provider is `claude-bridge`, the extension dynamically locates `@anthropic-ai/claude-agent-sdk` (shipped inside `pi-claude-bridge`'s own `node_modules`) and spawns a one-shot `query()` with `allowedTools: ["WebSearch"]` (or `["WebFetch"]`). The result text is captured and returned as the tool output. This means:

- No extra dependency to install — reuses what `pi-claude-bridge` already brought in.
- Auth comes from your `claude` CLI login, not an API key.
- It uses your subscription, not API credits.

## Adding a new provider

For an endpoint that uses `openai-responses` or `anthropic-messages`, configure its models in Pi's `models.json`. The extension selects a matching search model and uses Pi's resolved authentication. No provider-specific code is needed.

Use the steps below only when the provider uses a different search protocol or authentication flow. To add provider `foo`:

**1. Add an entry to the `PROVIDERS` map** at the top of `extensions/index.ts`:

```ts
foo: {
  name: "Foo Provider",
  nativeSearch: true,
  nativeFetch: false,
  envKey: "FOO_API_KEY",
},
```

**2. Implement the search function**:

```ts
async function fooSearch(
  query: string,
  model: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch("https://api.foo.com/search", {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ query, model }),
  });
  if (!res.ok)
    throw new Error(`Foo search failed (HTTP ${res.status})`);
  const data = (await res.json()) as any;
  // Format as numbered list with title, url, snippet
  return data.results
    .map(
      (r: any, i: number) =>
        `${i + 1}. **${r.title}**\n   ${r.url}\n   ${r.snippet}`,
    )
    .join("\n\n");
}
```

**3. Add a case to `doSearch`**:

```ts
case "foo":
  return { text: await fooSearch(query, model, apiKey, signal) };
```

That's it. The settings UI, status line, and fallback handling all pick it up automatically from the `PROVIDERS` map.

### Ollama specifics

When the active provider is `ollama`, the extension connects to Ollama's experimental web search and fetch REST endpoints at `http://localhost:11434/api/experimental/web_search` and `/api/experimental/web_fetch`. This means:

- No extra dependency to install — uses the local Ollama server.
- Respects the `OLLAMA_HOST` environment variable for custom hosts.
- If you get a 401 error, run `ollama signin` to authenticate.
- If Ollama is not running or web search is not enabled, the search falls back to DuckDuckGo with a clear error message.
- Both `web_search` and `web_fetch` are supported natively — no HTTP-based fallback needed for fetch either.

### Ollama Cloud specifics

When the active provider is `ollama-cloud`, the extension connects to Ollama Cloud's web search and fetch REST endpoints at `https://ollama.com/api/web_search` and `/api/web_fetch`. This means:

- Requires an `OLLAMA_API_KEY` environment variable or an `ollama-cloud` entry in `auth.json`.
- Respects the `OLLAMA_API_BASE` environment variable for custom base URLs.
- If using `pi-ollama-cloud` as the model provider, both `ollama_web_search`/`ollama_web_fetch` (from that extension) and `web_search`/`web_fetch` (from this extension) will be available. This extension's tools offer DuckDuckGo as a fallback if the cloud API fails.

## Development

```bash
git clone https://github.com/smalibary/pi-native-search.git
cd pi-native-search
# Edit extensions/index.ts, then test by symlinking into pi:
cp extensions/index.ts ~/.pi/agent/extensions/pi-native-search/index.ts
# In pi: /reload
```

The extension is a single TypeScript file (`extensions/index.ts`) that pi loads via `tsx` at runtime — no build step required.

## License

MIT — see [LICENSE](LICENSE). PRs welcome, especially for new provider backends.

## Acknowledgements

- [pi](https://github.com/badlogic/pi-mono) by Mario Zechner — the host TUI agent
- [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) by Eli Dickinson — provides the Claude Agent SDK that `claude-bridge` mode reuses
