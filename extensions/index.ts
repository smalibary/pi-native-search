/**
 * Pi Search Extension
 *
 * Adds web_search and web_fetch tools to pi.
 * Uses the current provider's native web search API when available
 * (ZAI, Google, OpenAI, xAI, Anthropic), falls back to DuckDuckGo otherwise.
 * ZAI search uses the Web Search Prime MCP endpoint (included in
 * Coding Plans) rather than the separate paid Web Search API.
 *
 * Usage:
 *   /search          - Toggle search tools on/off (only shows configured providers)
 *   /search providers - Show ALL providers and their capabilities
 *   /search config    - Show current config
 *   /search on|off    - Quick toggle
 *
 * Config persists in ~/.pi/agent/search-config.json
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import {
  getAgentDir,
  truncateHead,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import {
  Container,
  type SettingItem,
  SettingsList,
  Text,
  type SelectItem,
  SelectList,
} from "@mariozechner/pi-tui";
import { getSettingsListTheme } from "@mariozechner/pi-coding-agent";
import {
  anthropicSearch,
  claudeBridgeFetch,
  claudeBridgeSearch,
  ddgSearch,
  googleSearch,
  openaiSearch,
  xaiSearch,
  zaiSearch,
} from "./native-search.ts";

interface SearchConfig {
  enabled: boolean;
  searchEnabled: boolean;
  fetchEnabled: boolean;
  providerOverrides: Record<
    string,
    { searchEnabled?: boolean; fetchEnabled?: boolean }
  >;
}

const PROVIDERS: Record<
  string,
  {
    name: string;
    nativeSearch: boolean;
    nativeFetch: boolean;
    envKey: string;
    nativeSearchUrl?: string;
  }
> = {
  zai: {
    name: "ZAI (GLM)",
    nativeSearch: true,
    nativeFetch: true,
    envKey: "ZAI_API_KEY",
    nativeSearchUrl: "https://api.z.ai/api/mcp/web_search_prime/mcp",
  },
  "zai-coding-cn": {
    name: "ZAI Coding Plan (China)",
    nativeSearch: true,
    nativeFetch: true,
    envKey: "ZAI_CODING_CN_API_KEY",
    nativeSearchUrl: "https://open.bigmodel.cn/api/mcp/web_search_prime/mcp",
  },
  google: {
    name: "Google Gemini",
    nativeSearch: true,
    nativeFetch: false,
    envKey: "GEMINI_API_KEY",
  },
  openai: {
    name: "OpenAI",
    nativeSearch: true,
    nativeFetch: false,
    envKey: "OPENAI_API_KEY",
  },
  xai: {
    name: "xAI (Grok)",
    nativeSearch: true,
    nativeFetch: false,
    envKey: "XAI_API_KEY",
  },
  anthropic: {
    name: "Anthropic",
    nativeSearch: true,
    nativeFetch: false,
    envKey: "ANTHROPIC_API_KEY",
  },
  "claude-bridge": {
    name: "Claude Code (subscription)",
    nativeSearch: true,
    nativeFetch: true,
    envKey: "",
  },
  openrouter: {
    name: "OpenRouter",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "OPENROUTER_API_KEY",
  },
  deepseek: {
    name: "DeepSeek",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "DEEPSEEK_API_KEY",
  },
  mistral: {
    name: "Mistral",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "MISTRAL_API_KEY",
  },
  groq: {
    name: "Groq",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "GROQ_API_KEY",
  },
  cerebras: {
    name: "Cerebras",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "CEREBRAS_API_KEY",
  },
  huggingface: {
    name: "Hugging Face",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "HF_TOKEN",
  },
  fireworks: {
    name: "Fireworks",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "FIREWORKS_API_KEY",
  },
  cloudflare: {
    name: "Cloudflare",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "",
  },
  "amazon-bedrock": {
    name: "Amazon Bedrock",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "",
  },
  "azure-openai": {
    name: "Azure OpenAI",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "",
  },
  kimi: {
    name: "Kimi",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "KIMI_API_KEY",
  },
  minimax: {
    name: "MiniMax",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "MINIMAX_API_KEY",
  },
  "github-copilot": {
    name: "GitHub Copilot",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "",
  },
  vercel: {
    name: "Vercel AI Gateway",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "AI_GATEWAY_API_KEY",
  },
  opencode: {
    name: "OpenCode",
    nativeSearch: false,
    nativeFetch: false,
    envKey: "OPENCODE_API_KEY",
  },
};

// ─── Config ──────────────────────────────────────────────────────────────────

function getConfigPath() {
  return join(getAgentDir(), "search-config.json");
}

function loadConfig(): SearchConfig {
  try {
    const path = getConfigPath();
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf-8"));
  } catch {}
  return {
    enabled: true,
    searchEnabled: true,
    fetchEnabled: true,
    providerOverrides: {},
  };
}

function saveConfig(config: SearchConfig) {
  const dir = getAgentDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(getConfigPath(), JSON.stringify(config, null, 2), "utf-8");
}

// ─── API Key ──────────────────────────────────────────────────────────────────

function getApiKey(provider: string): string | undefined {
  const cap = PROVIDERS[provider];
  if (!cap?.envKey) return undefined;
  const key = process.env[cap.envKey];
  if (key) return key;
  try {
    const authPath = join(getAgentDir(), "auth.json");
    if (existsSync(authPath)) {
      const entry = JSON.parse(readFileSync(authPath, "utf-8"))[provider];
      if (entry?.type === "api_key" && entry.key && !entry.key.startsWith("!"))
        return entry.key;
    }
  } catch {}
  return undefined;
}

/** Check if a provider has credentials configured */
function hasCredentials(provider: string): boolean {
  // claude-bridge uses the `claude` CLI's own subscription auth — assume it's
  // available if the user has selected this provider in pi.
  if (provider === "claude-bridge") return true;
  if (getApiKey(provider)) return true;
  try {
    const authPath = join(getAgentDir(), "auth.json");
    if (existsSync(authPath)) {
      const entry = JSON.parse(readFileSync(authPath, "utf-8"))[provider];
      if (entry?.type === "oauth" && entry.refresh) return true;
    }
  } catch {}
  return false;
}

function isZaiProvider(provider: string): boolean {
  return provider === "zai" || provider === "zai-coding-cn";
}

// ─── Web Fetch ────────────────────────────────────────────────────────────────

async function httpFetch(url: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch(url, {
    signal,
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; PiSearch/1.0)",
      Accept: "text/html,text/plain,application/json",
    },
  });
  if (!res.ok) throw new Error(`Fetch ${res.status} ${res.statusText}`);
  const ct = res.headers.get("content-type") || "";
  let text = ct.includes("application/json")
    ? JSON.stringify(await res.json(), null, 2)
    : await res.text();
  if (ct.includes("text/html"))
    text = text
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const t = truncateHead(text, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });
  return (
    t.content +
    (t.truncated ? `\n\n[Truncated: ${t.outputLines}/${t.totalLines} lines]` : "")
  );
}

// ─── Dispatcher ───────────────────────────────────────────────────────────────

export async function doSearch(
  query: string,
  provider: string,
  model: string,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<{ text: string; nativeError?: string }> {
  const apiKey = getApiKey(provider);
  const cap = PROVIDERS[provider];
  // claude-bridge uses the `claude` CLI's own subscription auth, so it doesn't
  // need an api_key in pi's auth.json.
  const hasAuth = !!apiKey || provider === "claude-bridge";
  if (cap?.nativeSearch && hasAuth) {
    try {
      switch (provider) {
        case "zai":
        case "zai-coding-cn":
          return {
            text: await zaiSearch(
              query,
              apiKey!,
              cap.nativeSearchUrl!,
              signal,
            ),
          };
        case "google":
          return { text: await googleSearch(query, model, apiKey!, signal) };
        case "openai":
          return { text: await openaiSearch(query, model, apiKey!, signal) };
        case "xai":
          return { text: await xaiSearch(query, model, apiKey!, signal) };
        case "anthropic":
          return {
            text: await anthropicSearch(query, model, apiKey!, baseUrl, signal),
          };
        case "claude-bridge":
          return { text: await claudeBridgeSearch(query, signal) };
      }
    } catch (err: any) {
      return { text: await ddgSearch(query, signal), nativeError: err.message };
    }
  }
  return { text: await ddgSearch(query, signal) };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getCurrentProvider(ctx: ExtensionContext) {
  return ctx.model?.provider;
}
function getCurrentModel(ctx: ExtensionContext) {
  return ctx.model?.id ?? "";
}
function getCurrentBaseUrl(ctx: ExtensionContext) {
  return ctx.model?.baseUrl ?? "";
}
function isSearchAvailable(ctx: ExtensionContext, config: SearchConfig) {
  if (!config.enabled || !config.searchEnabled) return false;
  const p = getCurrentProvider(ctx);
  return p ? config.providerOverrides[p]?.searchEnabled !== false : false;
}
function isFetchAvailable(ctx: ExtensionContext, config: SearchConfig) {
  if (!config.enabled || !config.fetchEnabled) return false;
  const p = getCurrentProvider(ctx);
  return p ? config.providerOverrides[p]?.fetchEnabled !== false : false;
}

// ─── Extension ───────────────────────────────────────────────────────────────

export default function searchExtension(pi: ExtensionAPI) {
  let config = loadConfig();

  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description:
      "Search the web. Uses native provider search (ZAI MCP, Anthropic, Google, OpenAI, xAI) or DuckDuckGo fallback.",
    parameters: Type.Object({ query: Type.String({ description: "Search query" }) }),
    async execute(_id, params, signal, onUpdate, ctx) {
      if (!isSearchAvailable(ctx, config))
        return {
          content: [
            {
              type: "text" as const,
              text: "Web search disabled. Use /search to enable.",
            },
          ],
          details: { error: "disabled" },
        };
      const provider = getCurrentProvider(ctx) ?? "";
      const model = getCurrentModel(ctx);
      const baseUrl = getCurrentBaseUrl(ctx);
      const cap = PROVIDERS[provider];
      const hasNative =
        !!cap?.nativeSearch &&
        (!!getApiKey(provider) || provider === "claude-bridge");
      onUpdate?.({
        content: [
          {
            type: "text" as const,
            text: `Searching${hasNative ? ` (native: ${provider})` : " (DuckDuckGo)"}: "${params.query}"...`,
          },
        ],
      });
      try {
        const { text, nativeError } = await doSearch(
          params.query,
          provider,
          model,
          baseUrl,
          signal,
        );
        const out = nativeError
          ? `> Native failed (${nativeError.slice(0, 80)}), used DuckDuckGo.\n\n${text}`
          : text;
        return {
          content: [{ type: "text" as const, text: out }],
          details: {
            query: params.query,
            provider,
            method: hasNative && !nativeError ? "native" : "ddg",
          },
        };
      } catch (err: any) {
        if (signal?.aborted)
          return { content: [{ type: "text" as const, text: "Cancelled." }] };
        return {
          content: [{ type: "text" as const, text: `Error: ${err.message}` }],
          isError: true,
        };
      }
    },
    renderCall(a, t) {
      return new Text(
        t.fg("toolTitle", t.bold("web_search ")) + t.fg("muted", `"${a.query}"`),
        0,
        0,
      );
    },
    renderResult(r, { expanded, isPartial }, t) {
      if (isPartial) return new Text(t.fg("warning", "Searching..."), 0, 0);
      const text = r.content[0]?.text ?? "",
        lines = text.split("\n").length;
      return expanded
        ? new Text(text, 0, 0)
        : new Text(
            t.fg("success", "Found results") + t.fg("dim", ` (${lines} lines)`),
            0,
            0,
          );
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description: "Fetch a web page's text content. Truncated to 50KB / 2000 lines.",
    parameters: Type.Object({ url: Type.String({ description: "URL" }) }),
    async execute(_id, params, signal, onUpdate, ctx) {
      if (!isFetchAvailable(ctx, config))
        return { content: [{ type: "text" as const, text: "Web fetch disabled." }] };
      const provider = getCurrentProvider(ctx) ?? "";
      const cap = PROVIDERS[provider];
      const useNative = !!cap?.nativeFetch && provider === "claude-bridge";
      onUpdate?.({
        content: [
          {
            type: "text" as const,
            text: `Fetching${useNative ? ` (native: ${provider})` : ""} ${params.url}...`,
          },
        ],
      });
      try {
        let text: string;
        let nativeError: string | undefined;
        if (useNative) {
          try {
            text = await claudeBridgeFetch(params.url, signal);
          } catch (err: any) {
            nativeError = err.message;
            text = await httpFetch(params.url, signal);
          }
        } else {
          text = await httpFetch(params.url, signal);
        }
        const out = nativeError
          ? `> Native failed (${nativeError.slice(0, 80)}), used local fetch.\n\n${text}`
          : text;
        return {
          content: [{ type: "text" as const, text: out }],
          details: {
            url: params.url,
            provider,
            method: useNative && !nativeError ? "native" : "local",
          },
        };
      } catch (err: any) {
        if (signal?.aborted)
          return { content: [{ type: "text" as const, text: "Cancelled." }] };
        return {
          content: [{ type: "text" as const, text: `Error: ${err.message}` }],
          isError: true,
        };
      }
    },
    renderCall(a, t) {
      return new Text(
        t.fg("toolTitle", t.bold("web_fetch ")) + t.fg("muted", a.url),
        0,
        0,
      );
    },
    renderResult(r, { expanded, isPartial }, t) {
      if (isPartial) return new Text(t.fg("warning", "Fetching..."), 0, 0);
      const text = r.content[0]?.text ?? "",
        lines = text.split("\n").length;
      return expanded
        ? new Text(text, 0, 0)
        : new Text(
            t.fg("success", "Fetched") + t.fg("dim", ` (${lines} lines)`),
            0,
            0,
          );
    },
  });

  // ─── Commands ───────────────────────────────────────────────────────────

  pi.registerCommand("search", {
    description: "Configure web search & fetch tools",
    getArgumentCompletions(p) {
      return ["on", "off", "providers", "config"]
        .filter((c) => c.startsWith(p))
        .map((c) => ({ value: c, label: c }));
    },
    handler: async (args, ctx) => {
      const sub = args?.trim().toLowerCase();
      if (sub === "providers") {
        await showProviders(ctx);
        return;
      }
      if (sub === "config") {
        showConfig(ctx);
        return;
      }
      if (sub === "on") {
        config.enabled = true;
        config.searchEnabled = true;
        config.fetchEnabled = true;
        saveConfig(config);
        pi.setActiveTools([...pi.getActiveTools(), "web_search", "web_fetch"]);
        ctx.ui.notify("Search enabled", "info");
        return;
      }
      if (sub === "off") {
        config.enabled = false;
        saveConfig(config);
        pi.setActiveTools(
          pi.getActiveTools().filter((t) => t !== "web_search" && t !== "web_fetch"),
        );
        ctx.ui.notify("Search disabled", "info");
        return;
      }
      await showSearchSettings(ctx);
    },
  });

  // ─── Settings: only configured providers ────────────────────────────────

  async function showSearchSettings(ctx: ExtensionContext) {
    await ctx.ui.custom((tui, theme, _kb, done) => {
      const items: SettingItem[] = [
        {
          id: "enabled",
          label: "Search Extension",
          currentValue: config.enabled ? "enabled" : "disabled",
          values: ["enabled", "disabled"],
        },
        {
          id: "search",
          label: "Web Search",
          currentValue: config.searchEnabled ? "enabled" : "disabled",
          values: ["enabled", "disabled"],
        },
        {
          id: "fetch",
          label: "Web Fetch",
          currentValue: config.fetchEnabled ? "enabled" : "disabled",
          values: ["enabled", "disabled"],
        },
      ];

      const currentProvider = getCurrentProvider(ctx);
      for (const pid of Object.keys(PROVIDERS).sort()) {
        if (!hasCredentials(pid) && pid !== currentProvider) continue;
        const cap = PROVIDERS[pid]!;
        const override = config.providerOverrides[pid];
        const native = cap.nativeSearch ? " [native]" : "";
        const current = pid === currentProvider ? " ← current" : "";
        items.push({
          id: `provider:${pid}:search`,
          label: `${cap.name}${native}${current} - Search`,
          currentValue: override?.searchEnabled === false ? "disabled" : "enabled",
          values: ["enabled", "disabled"],
        });
      }

      const container = new Container();
      container.addChild(new Text(theme.fg("accent", theme.bold("Search Settings"))));
      container.addChild(
        new Text(
          theme.fg(
            "dim",
            "Showing configured providers only • /search providers for all",
          ),
        ),
      );
      container.addChild(new Text(""));

      const settingsList = new SettingsList(
        items,
        Math.min(items.length + 2, 20),
        getSettingsListTheme(),
        (id, val) => {
          if (id === "enabled") config.enabled = val === "enabled";
          else if (id === "search") config.searchEnabled = val === "enabled";
          else if (id === "fetch") config.fetchEnabled = val === "enabled";
          else if (id.startsWith("provider:")) {
            const pid = id.split(":")[1]!;
            if (!config.providerOverrides[pid]) config.providerOverrides[pid] = {};
            config.providerOverrides[pid]!.searchEnabled = val === "enabled";
          }
          saveConfig(config);
          applyToolsConfig(ctx);
        },
        () => done(undefined),
      );
      container.addChild(settingsList);
      container.addChild(
        new Text(theme.fg("dim", "↑↓ navigate • tab toggle • esc close")),
      );
      return {
        render(w: number) {
          return container.render(w);
        },
        invalidate() {
          container.invalidate();
        },
        handleInput(d: string) {
          settingsList.handleInput(d);
          tui.requestRender();
        },
      };
    });
  }

  // ─── All providers view ─────────────────────────────────────────────────

  async function showProviders(ctx: ExtensionContext) {
    const currentProvider = getCurrentProvider(ctx);
    const currentModel = getCurrentModel(ctx);
    const items: SelectItem[] = Object.entries(PROVIDERS)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, cap]) => ({
        value: id,
        label: `${cap.name}${id === currentProvider ? " ← current" : ""}${hasCredentials(id) ? " ✓" : ""}`,
        description: `search: ${cap.nativeSearch ? `native (${isZaiProvider(id) ? "MCP" : id === "anthropic" ? "web_search server tool" : `model: ${id === currentProvider ? currentModel : "?"}`})` : "duckduckgo"} | key: ${hasCredentials(id) ? "yes" : "no"}`,
      }));

    await ctx.ui.custom((tui, theme, _kb, done) => {
      const container = new Container();
      container.addChild(new Text(theme.fg("accent", theme.bold("All Providers"))));
      container.addChild(new Text(theme.fg("dim", "✓ = has API key")));
      container.addChild(new Text(""));
      const sl = new SelectList(items, Math.min(items.length, 15), {
        selectedPrefix: (t) => theme.fg("accent", t),
        selectedText: (t) => theme.fg("accent", t),
        description: (t) => theme.fg("muted", t),
        scrollInfo: (t) => theme.fg("dim", t),
        noMatch: (t) => theme.fg("warning", t),
      });
      sl.onSelect = () => {};
      sl.onCancel = () => done(undefined);
      container.addChild(sl);
      container.addChild(new Text(theme.fg("dim", "esc close")));
      return {
        render(w: number) {
          return container.render(w);
        },
        invalidate() {
          container.invalidate();
        },
        handleInput(d: string) {
          sl.handleInput(d);
          tui.requestRender();
        },
      };
    });
  }

  function showConfig(ctx: ExtensionContext) {
    const provider = getCurrentProvider(ctx);
    const model = getCurrentModel(ctx);
    const baseUrl = getCurrentBaseUrl(ctx);
    const cap = provider ? PROVIDERS[provider] : undefined;
    ctx.ui.notify(
      [
        `Extension: ${config.enabled ? "enabled" : "disabled"}`,
        `Search: ${config.searchEnabled ? "enabled" : "disabled"} | Fetch: ${config.fetchEnabled ? "enabled" : "disabled"}`,
        ``,
        `Provider: ${cap?.name ?? provider ?? "?"} ${hasCredentials(provider ?? "") ? "✓" : "✗"}`,
        `Model: ${model || "?"}`,
        `Base URL: ${baseUrl || "?"}`,
        `Native: ${cap?.nativeSearch ? `yes` : "no"} | Fallback: DuckDuckGo`,
      ].join("\n"),
      "info",
    );
  }

  // ─── Apply ──────────────────────────────────────────────────────────────

  function applyToolsConfig(ctx: ExtensionContext) {
    const a = pi
      .getActiveTools()
      .filter((t) => t !== "web_search" && t !== "web_fetch");
    if (config.enabled && isSearchAvailable(ctx, config)) a.push("web_search");
    if (config.enabled && isFetchAvailable(ctx, config)) a.push("web_fetch");
    pi.setActiveTools(a);
  }

  function updateStatus(ctx: ExtensionContext) {
    if (!config.enabled) {
      ctx.ui.setStatus("search", undefined);
      return;
    }
    const p = getCurrentProvider(ctx);
    const model = getCurrentModel(ctx);
    const cap = p ? PROVIDERS[p] : undefined;
    const m =
      cap?.nativeSearch && hasCredentials(p ?? "")
        ? `native:${isZaiProvider(p ?? "") ? "mcp" : p === "claude-bridge" ? "cc-sdk" : model || "?"}`
        : "ddg";
    const fetchBackend =
      cap?.nativeFetch && hasCredentials(p ?? "") && p === "claude-bridge"
        ? "fetch:cc-sdk"
        : "fetch";
    const parts: string[] = [];
    if (config.searchEnabled) parts.push(`search:${m}`);
    if (config.fetchEnabled) parts.push(fetchBackend);
    ctx.ui.setStatus(
      "search",
      parts.length
        ? ctx.ui.theme.fg("accent", `search[${parts.join(",")}]`)
        : undefined,
    );
  }

  pi.on("session_start", async (_, ctx) => {
    config = loadConfig();
    applyToolsConfig(ctx);
    updateStatus(ctx);
  });
  pi.on("model_select", async (_, ctx) => {
    config = loadConfig();
    applyToolsConfig(ctx);
    updateStatus(ctx);
  });
  pi.on("session_tree", async (_, ctx) => {
    config = loadConfig();
    applyToolsConfig(ctx);
    updateStatus(ctx);
  });
}
