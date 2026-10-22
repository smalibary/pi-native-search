/**
 * Pi Search Extension
 *
 * Adds web_search and web_fetch tools to pi.
 * Uses the current provider's native web search API when available
 * (ZAI, Google, OpenAI, GitHub Copilot, xAI, Anthropic, Ollama, Ollama Cloud), falls back to DuckDuckGo otherwise.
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
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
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
  }
> = {
  zai: {
    name: "ZAI (GLM)",
    nativeSearch: true,
    nativeFetch: true,
    envKey: "ZAI_API_KEY",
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
    nativeSearch: true,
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
  ollama: {
    name: "Ollama (local)",
    nativeSearch: true,
    nativeFetch: true,
    envKey: "",
  },
  "ollama-cloud": {
    name: "Ollama Cloud",
    nativeSearch: true,
    nativeFetch: true,
    envKey: "OLLAMA_API_KEY",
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

interface CopilotAuth {
  token: string;
  baseUrl: string;
}

function getCopilotAuth(): CopilotAuth | undefined {
  try {
    const authPath = join(getAgentDir(), "auth.json");
    if (!existsSync(authPath)) return undefined;
    const entry = JSON.parse(readFileSync(authPath, "utf-8"))["github-copilot"];
    if (entry?.type !== "oauth" || typeof entry.access !== "string" || !entry.access)
      return undefined;
    const proxyHost = entry.access.match(/proxy-ep=([^;]+)/)?.[1];
    const baseUrl = proxyHost
      ? `https://${proxyHost.replace(/^proxy\./, "api.")}`
      : typeof entry.enterpriseUrl === "string" && entry.enterpriseUrl
        ? `https://copilot-api.${entry.enterpriseUrl}`
        : "https://api.individual.githubcopilot.com";
    return { token: entry.access, baseUrl };
  } catch {}
  return undefined;
}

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
  // ollama uses a local server — assume it's available if the user has selected it.
  if (provider === "ollama") return true;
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

// ─── ZAI MCP Web Search ──────────────────────────────────────────────────────

const ZAI_MCP_URL = "https://api.z.ai/api/mcp/web_search_prime/mcp";

interface McpSession {
  sessionId: string;
}

async function mcpInit(apiKey: string, signal?: AbortSignal): Promise<McpSession> {
  const res = await fetch(ZAI_MCP_URL, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "pi-search", version: "0.1.0" },
      },
    }),
  });
  if (!res.ok)
    throw new Error(`ZAI MCP init ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const sessionId = res.headers.get("Mcp-Session-Id");
  if (!sessionId) throw new Error("ZAI MCP: no session ID returned");
  return { sessionId };
}

async function mcpCall<T = any>(
  session: McpSession,
  apiKey: string,
  method: string,
  params: Record<string, unknown>,
  id: number,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(ZAI_MCP_URL, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json, text/event-stream",
      "Mcp-Session-Id": session.sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!res.ok)
    throw new Error(
      `ZAI MCP ${method} ${res.status}: ${(await res.text()).slice(0, 200)}`,
    );
  const text = await res.text();
  const lines = text.split("\n");
  for (const line of lines) {
    if (line.startsWith("data:")) {
      const json = JSON.parse(line.slice(5).trim());
      if (json.error) throw new Error(`ZAI MCP: ${json.error.message}`);
      return json.result as T;
    }
  }
  throw new Error("ZAI MCP: no data in response");
}

async function zaiSearch(
  query: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const session = await mcpInit(apiKey, signal);
  const result = (await mcpCall(
    session,
    apiKey,
    "tools/call",
    {
      name: "web_search_prime",
      arguments: { search_query: query },
    },
    2,
    signal,
  )) as any;

  const content = result?.content?.[0]?.text;
  if (!content) return "No results found.";

  let parsed: unknown = content;
  for (let i = 0; i < 3; i++) {
    if (typeof parsed !== "string") break;
    try {
      parsed = JSON.parse(parsed);
    } catch {
      break;
    }
  }

  if (!Array.isArray(parsed))
    return typeof parsed === "string" ? parsed : "No results found.";

  const results = parsed as {
    title: string;
    link: string;
    content: string;
    refer: string;
  }[];
  if (!results.length) return "No results found.";

  const parts: string[] = [];
  for (let i = 0; i < Math.min(results.length, 8); i++) {
    const r = results[i]!;
    parts.push(`${i + 1}. **${r.title}**\n   ${r.link}\n   ${r.content}`);
  }
  return parts.join("\n\n");
}

// ─── Anthropic Web Search ─────────────────────────────────────────────────────

interface SearchApiConfig {
  apiKey: string;
  baseUrl?: string;
  headers?: HeadersInit;
}

async function anthropicSearch(
  query: string,
  model: string,
  config: SearchApiConfig,
  signal?: AbortSignal,
): Promise<string> {
  const base = (config.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  const url = base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
  const headers = new Headers(config.headers);
  headers.set("Content-Type", "application/json");
  if (
    config.apiKey &&
    !headers.has("x-api-key") &&
    !headers.has("authorization") &&
    !headers.has("api-key")
  )
    headers.set("x-api-key", config.apiKey);
  if (!headers.has("anthropic-version"))
    headers.set("anthropic-version", "2023-06-01");
  const res = await fetch(url, {
    method: "POST",
    signal,
    headers,
    body: JSON.stringify({
      model,
      max_tokens: 4096,
      messages: [{ role: "user", content: query }],
      tools: [{ type: "web_search_20250305", name: "web_search" }],
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as any;
  if (data.type === "error" || data.error)
    throw new Error("Anthropic search did not complete.");

  const parts: string[] = [];
  const sources: { title: string; url: string }[] = [];

  for (const block of data.content || []) {
    if (block.type === "text") {
      parts.push(block.text);
      for (const cit of block.citations || []) {
        if (cit.type === "web_search_result_location")
          sources.push({ title: cit.title || "", url: cit.url || "" });
      }
    } else if (block.type === "web_search_tool_result") {
      for (const result of block.content || []) {
        if (result.type === "web_search_result")
          sources.push({ title: result.title || "", url: result.url || "" });
      }
    }
  }

  if (sources.length) {
    parts.push("\n## Sources:");
    for (const s of sources.slice(0, 8)) parts.push(`- [${s.title}](${s.url})`);
  }

  return parts.join("\n") || "No results found.";
}

// ─── Other Native Search ─────────────────────────────────────────────────────

async function googleSearch(
  query: string,
  model: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: query }] }],
        tools: [{ google_search: {} }],
      }),
    },
  );
  if (!res.ok)
    throw new Error(`Google ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as any;
  const parts: string[] = [];
  const c = data.candidates?.[0];
  if (c?.content?.parts?.[0]?.text) parts.push(c.content.parts[0].text);
  if (c?.groundingMetadata?.groundingChunks) {
    parts.push("\n## Sources:");
    for (const ch of c.groundingMetadata.groundingChunks.slice(0, 8))
      if (ch.web) parts.push(`- [${ch.web.title}](${ch.web.uri})`);
  }
  return parts.join("\n") || "No results found.";
}

interface ResponsesOutput {
  status?: string;
  error?: unknown;
  output?: Array<{
    type?: string;
    content?: Array<{
      text?: string;
      annotations?: Array<{ type?: string; title?: string; url?: string }>;
    }>;
  }>;
}

function formatResponsesOutput(data: ResponsesOutput): string {
  if (data.error || (data.status && data.status !== "completed"))
    throw new Error("Responses search did not complete.");
  const parts: string[] = [];
  for (const item of data.output ?? []) {
    const content = item.content?.[0];
    if (item.type !== "message" || !content?.text) continue;
    parts.push(content.text);
    const urls =
      content.annotations
        ?.filter((annotation) => annotation.type === "url_citation")
        .map((annotation) => `- [${annotation.title}](${annotation.url})`) ?? [];
    if (urls.length) {
      parts.push("\n## Sources:");
      parts.push(...urls.slice(0, 8));
    }
  }
  return parts.join("\n") || "No results found.";
}

async function openaiSearch(
  query: string,
  model: string,
  config: SearchApiConfig,
  signal?: AbortSignal,
): Promise<string> {
  const headers = new Headers(config.headers);
  headers.set("Content-Type", "application/json");
  if (
    config.apiKey &&
    !headers.has("authorization") &&
    !headers.has("x-api-key") &&
    !headers.has("api-key")
  )
    headers.set("Authorization", `Bearer ${config.apiKey}`);
  const baseUrl = (config.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
  const res = await fetch(`${baseUrl}/responses`, {
    method: "POST",
    signal,
    headers,
    body: JSON.stringify({
      model,
      tools: [{ type: "web_search" }],
      input: query,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as ResponsesOutput;
  return formatResponsesOutput(data);
}

const COPILOT_HEADERS = {
  "Content-Type": "application/json",
  "Copilot-Integration-Id": "vscode-chat",
  "Editor-Version": "vscode/1.99.0",
  "User-Agent": "GitHubCopilotChat/0.26.7",
  "Openai-Intent": "conversation-edits",
};

function copilotHeaders(token: string) {
  return { ...COPILOT_HEADERS, Authorization: `Bearer ${token}` };
}

async function pickCopilotSearchModel(
  auth: CopilotAuth,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const res = await fetch(`${auth.baseUrl}/models`, {
    signal,
    headers: copilotHeaders(auth.token),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as {
    data?: Array<{ id: string; supported_endpoints?: string[] }>;
  };
  return (data.data ?? [])
    .filter((item) => item.supported_endpoints?.includes("/responses"))
    .map((item) => item.id)
    .filter((id) => /^gpt-.*-luna$/i.test(id))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
}

async function copilotSearch(
  query: string,
  auth: CopilotAuth,
  signal?: AbortSignal,
): Promise<string> {
  const model = await pickCopilotSearchModel(auth, signal);
  if (!model) throw new Error("No GPT Luna model supports the Responses API");
  return openaiSearch(
    query,
    model,
    {
      apiKey: auth.token,
      baseUrl: auth.baseUrl,
      headers: copilotHeaders(auth.token),
    },
    signal,
  );
}

async function xaiSearch(
  query: string,
  model: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch("https://api.x.ai/v1/responses", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      tools: [{ type: "web_search" }],
      input: query,
    }),
  });
  if (!res.ok)
    throw new Error(`xAI ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as any;
  const parts: string[] = [];
  for (const item of data.output || [])
    if (item.type === "message" && item.content?.[0]?.text)
      parts.push(item.content[0].text);
  if (data.citations?.length) {
    parts.push("\n## Sources:");
    for (const c of data.citations.slice(0, 8)) parts.push(`- ${c}`);
  }
  return parts.join("\n") || "No results found.";
}

// ─── Claude Code (via claude-agent-sdk) ─────────────────────────────────────
//
// Delegates web_search to a one-shot Claude Code query with WebSearch enabled.
// Reuses the SDK that ships inside pi-claude-bridge so we don't need a separate
// install. Auth comes from the `claude` CLI's own subscription credentials.

let cachedSdkModule: any = null;

async function loadClaudeAgentSdk(): Promise<any> {
  if (cachedSdkModule) return cachedSdkModule;
  const candidates = [
    // Windows global npm
    join(
      homedir(),
      "AppData",
      "Roaming",
      "npm",
      "node_modules",
      "pi-claude-bridge",
      "package.json",
    ),
    // Unix global npm
    "/usr/local/lib/node_modules/pi-claude-bridge/package.json",
    "/usr/lib/node_modules/pi-claude-bridge/package.json",
    join(
      homedir(),
      ".npm-global",
      "lib",
      "node_modules",
      "pi-claude-bridge",
      "package.json",
    ),
    // Pi's own extensions dir if user installed locally
    join(getAgentDir(), "extensions", "pi-claude-bridge", "package.json"),
  ];
  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    try {
      const req = createRequire(cand);
      const sdkPath = req.resolve("@anthropic-ai/claude-agent-sdk");
      cachedSdkModule = await import(pathToFileURL(sdkPath).href);
      return cachedSdkModule;
    } catch {}
  }
  throw new Error(
    "Could not locate @anthropic-ai/claude-agent-sdk. Is pi-claude-bridge installed?",
  );
}

async function claudeBridgeSearch(
  query: string,
  signal?: AbortSignal,
): Promise<string> {
  const sdk = await loadClaudeAgentSdk();
  const sdkQuery = sdk.query({
    prompt:
      `Search the web for: ${query}\n\n` +
      "Use the WebSearch tool. Report results as a numbered list with title, " +
      "URL, and a brief snippet from each result. Do not add commentary beyond " +
      "what the search returned.",
    options: {
      cwd: process.cwd(),
      permissionMode: "bypassPermissions",
      allowedTools: ["WebSearch"],
      systemPrompt: { type: "preset", preset: "claude_code" },
      settingSources: [],
    },
  });

  const onAbort = () => {
    sdkQuery.interrupt().catch(() => {});
    try {
      sdkQuery.close();
    } catch {}
  };
  if (signal?.aborted) {
    onAbort();
    throw new Error("Aborted");
  }
  signal?.addEventListener("abort", onAbort, { once: true });

  let responseText = "";
  try {
    for await (const message of sdkQuery) {
      if (signal?.aborted) break;
      if (
        message.type === "result" &&
        message.subtype === "success" &&
        message.result
      ) {
        responseText = message.result;
      }
    }
    return responseText || "No results found.";
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      sdkQuery.close();
    } catch {}
  }
}

async function claudeBridgeFetch(
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  const sdk = await loadClaudeAgentSdk();
  const sdkQuery = sdk.query({
    prompt:
      `Fetch this URL: ${url}\n\n` +
      "Use the WebFetch tool. Return the page's main content as plain " +
      "text or markdown. Do not summarise. Do not add commentary.",
    options: {
      cwd: process.cwd(),
      permissionMode: "bypassPermissions",
      allowedTools: ["WebFetch"],
      systemPrompt: { type: "preset", preset: "claude_code" },
      settingSources: [],
    },
  });

  const onAbort = () => {
    sdkQuery.interrupt().catch(() => {});
    try {
      sdkQuery.close();
    } catch {}
  };
  if (signal?.aborted) {
    onAbort();
    throw new Error("Aborted");
  }
  signal?.addEventListener("abort", onAbort, { once: true });

  let responseText = "";
  try {
    for await (const message of sdkQuery) {
      if (signal?.aborted) break;
      if (
        message.type === "result" &&
        message.subtype === "success" &&
        message.result
      ) {
        responseText = message.result;
      }
    }
    return responseText || "No content returned.";
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      sdkQuery.close();
    } catch {}
  }
}

// ─── Ollama Web Search & Fetch ──────────────────────────────────────────────
//
// Uses Ollama's experimental /api/experimental/web_search and web_fetch endpoints.
// Requires a local Ollama instance with web search enabled (ollama serve).
// May require `ollama signin` if auth is needed (401 response).
// Respects the OLLAMA_HOST environment variable for custom host.

function getOllamaHost(): string {
  const envHost = process.env.OLLAMA_HOST;
  if (envHost) {
    // OLLAMA_HOST may be just a host:port or a full URL
    if (envHost.startsWith("http://") || envHost.startsWith("https://")) {
      return envHost.replace(/\/+$/, "");
    }
    return `http://${envHost}`;
  }
  return "http://localhost:11434";
}

interface OllamaSearchResponse {
  results: Array<{
    title: string;
    url: string;
    content: string;
  }>;
}

interface OllamaFetchResponse {
  title: string;
  content: string;
  links: string[];
}

class OllamaAuthError extends Error {
  constructor() {
    super("Unauthorized. Run `ollama signin` to authenticate.");
    this.name = "OllamaAuthError";
  }
}

class OllamaConnectionError extends Error {
  constructor(host: string) {
    super(
      `Could not connect to Ollama at ${host}. Make sure Ollama is running and web search is enabled.`,
    );
    this.name = "OllamaConnectionError";
  }
}

async function ollamaSearch(
  query: string,
  signal?: AbortSignal,
): Promise<string> {
  const host = getOllamaHost();
  let res: Response;
  try {
    res = await fetch(`${host}/api/experimental/web_search`, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, max_results: 8 }),
    });
  } catch (err: any) {
    if (err?.cause?.code === "ECONNREFUSED" || err?.message?.includes("ECONNREFUSED"))
      throw new OllamaConnectionError(host);
    throw err;
  }
  if (res.status === 401) throw new OllamaAuthError();
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Ollama search ${res.status}: ${(errText || res.statusText).slice(0, 200)}`,
    );
  }
  const data = (await res.json()) as OllamaSearchResponse;
  if (!data.results?.length) return "No results found.";
  const parts: string[] = [];
  for (let i = 0; i < Math.min(data.results.length, 8); i++) {
    const r = data.results[i]!;
    parts.push(`${i + 1}. **${r.title}**\n   ${r.url}\n   ${r.content}`);
  }
  return parts.join("\n\n");
}

async function ollamaFetch(
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  const host = getOllamaHost();
  let res: Response;
  try {
    res = await fetch(`${host}/api/experimental/web_fetch`, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
  } catch (err: any) {
    if (err?.cause?.code === "ECONNREFUSED" || err?.message?.includes("ECONNREFUSED"))
      throw new OllamaConnectionError(host);
    throw err;
  }
  if (res.status === 401) throw new OllamaAuthError();
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Ollama fetch ${res.status}: ${(errText || res.statusText).slice(0, 200)}`,
    );
  }
  const data = (await res.json()) as OllamaFetchResponse;
  const parts: string[] = [];
  if (data.title) parts.push(`Title: ${data.title}`);
  if (data.content) {
    parts.push("");
    parts.push(data.content);
  }
  if (data.links?.length) {
    parts.push("");
    parts.push(`Links found: ${data.links.length}`);
    for (const l of data.links.slice(0, 10)) parts.push(`  - ${l}`);
  }
  const text = parts.join("\n");
  const t = truncateHead(text, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });
  return (
    t.content +
    (t.truncated ? `\n\n[Truncated: ${t.outputLines}/${t.totalLines} lines]` : "")
  );
}

// ─── Ollama Cloud Web Search & Fetch ─────────────────────────────────────────
//
// Uses Ollama Cloud's /api/web_search and /api/web_fetch endpoints.
// Requires an Ollama Cloud API key (OLLAMA_API_KEY env var or auth.json).
// Respects the OLLAMA_API_BASE env var for custom base URL.

function getOllamaCloudBase(): string {
  return (
    process.env.OLLAMA_API_BASE || "https://ollama.com"
  ).replace(/\/+$/, "");
}

interface OllamaCloudSearchResponse {
  results: Array<{
    title: string;
    url: string;
    content: string;
  }>;
}

interface OllamaCloudFetchResponse {
  title: string;
  content: string;
  links: string[];
}

async function ollamaCloudSearch(
  query: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const base = getOllamaCloudBase();
  const res = await fetch(`${base}/api/web_search`, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ query, max_results: 8 }),
  });
  if (res.status === 401) throw new Error("Unauthorized. Check your OLLAMA_API_KEY.");
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Ollama Cloud search ${res.status}: ${(errText || res.statusText).slice(0, 200)}`,
    );
  }
  const data = (await res.json()) as OllamaCloudSearchResponse;
  if (!data.results?.length) return "No results found.";
  const parts: string[] = [];
  for (let i = 0; i < Math.min(data.results.length, 8); i++) {
    const r = data.results[i]!;
    parts.push(`${i + 1}. **${r.title}**\n   ${r.url}\n   ${r.content}`);
  }
  return parts.join("\n\n");
}

async function ollamaCloudFetch(
  url: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const base = getOllamaCloudBase();
  const res = await fetch(`${base}/api/web_fetch`, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ url }),
  });
  if (res.status === 401) throw new Error("Unauthorized. Check your OLLAMA_API_KEY.");
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Ollama Cloud fetch ${res.status}: ${(errText || res.statusText).slice(0, 200)}`,
    );
  }
  const data = (await res.json()) as OllamaCloudFetchResponse;
  const parts: string[] = [];
  if (data.title) parts.push(`Title: ${data.title}`);
  if (data.content) {
    parts.push("");
    parts.push(data.content);
  }
  if (data.links?.length) {
    parts.push("");
    parts.push(`Links found: ${data.links.length}`);
    for (const l of data.links.slice(0, 10)) parts.push(`  - ${l}`);
  }
  const text = parts.join("\n");
  const t = truncateHead(text, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });
  return (
    t.content +
    (t.truncated ? `\n\n[Truncated: ${t.outputLines}/${t.totalLines} lines]` : "")
  );
}

// ─── DuckDuckGo Fallback ─────────────────────────────────────────────────────

function extractDdgUrl(raw: string): string {
  const uddg = raw.match(/[?&]uddg=([^&]+)/)?.[1];
  if (uddg) {
    try {
      return decodeURIComponent(uddg);
    } catch {}
  }
  if (raw.startsWith("//")) return `https:${raw}`;
  return raw;
}

async function ddgSearch(query: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    {
      signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; PiSearch/1.0)" },
    },
  );
  if (!res.ok) throw new Error(`DuckDuckGo ${res.status}`);
  const html = await res.text();
  const titles: { url: string; title: string }[] = [];
  const snippets: string[] = [];
  let m: RegExpExecArray | null;
  const tr = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = tr.exec(html)) && titles.length < 8)
    titles.push({
      url: extractDdgUrl(m[1]!),
      title: m[2]!.replace(/<[^>]+>/g, "").trim(),
    });
  const sr = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = sr.exec(html)) && snippets.length < 8)
    snippets.push(m[1]!.replace(/<[^>]+>/g, "").trim());
  const results: string[] = [];
  for (let i = 0; i < titles.length; i++) {
    results.push(
      `${i + 1}. **${titles[i]!.title}**\n   ${titles[i]!.url}${snippets[i] ? `\n   ${snippets[i]}` : ""}`,
    );
  }
  return results.join("\n\n") || `No results found for "${query}".`;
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

// ─── API-compatible model search ──────────────────────────────────────────────

function getApiFamilySearchModel(ctx: ExtensionContext) {
  const active = ctx.model;
  if (
    !active ||
    active.provider === "github-copilot" ||
    (active.api !== "openai-responses" && active.api !== "anthropic-messages")
  )
    return undefined;

  const available = ctx.modelRegistry
    .getAvailable()
    .filter((model) => model.provider === active.provider && model.api === active.api);
  const modelParts = (id: string) => {
    const normalized = id.replace(/\[[^\]]*\]/g, "");
    const snapshot = normalized.match(/-(\d{8})$/)?.[1];
    return {
      version: normalized.replace(/-\d{8}$/, ""),
      snapshot: Number(snapshot ?? 0),
    };
  };
  const latest = (models: typeof available) =>
    [...models].sort((a, b) => {
      const left = modelParts(a.id);
      const right = modelParts(b.id);
      return (
        right.version.localeCompare(left.version, undefined, { numeric: true }) ||
        right.snapshot - left.snapshot
      );
    })[0];

  if (active.api === "openai-responses")
    return latest(
      available.filter(
        (model) => /gpt/i.test(model.id) && /luna/i.test(model.id),
      ),
    );
  if (active.api === "anthropic-messages")
    return (
      latest(available.filter((model) => /sonnet/i.test(model.id))) ??
      latest(available.filter((model) => /haiku/i.test(model.id)))
    );
}

async function configuredApiSearch(
  query: string,
  model: NonNullable<ExtensionContext["model"]>,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<string> {
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new Error("Native search credentials are unavailable.");

  const headers = new Headers(model.headers);
  new Headers(auth.headers).forEach((value, key) => headers.set(key, value));
  const request: SearchApiConfig = {
    apiKey: auth.apiKey ?? "",
    baseUrl: auth.baseUrl || model.baseUrl,
    headers,
  };
  if (model.api === "openai-responses")
    return openaiSearch(query, model.id, request, signal);
  if (model.api === "anthropic-messages")
    return anthropicSearch(query, model.id, request, signal);
  throw new Error("Unsupported native search API family.");
}

// ─── Dispatcher ───────────────────────────────────────────────────────────────

async function doSearch(
  query: string,
  ctx: ExtensionContext,
  signal?: AbortSignal,
  apiFamilyModel?: NonNullable<ExtensionContext["model"]>,
): Promise<{ text: string; nativeError?: string }> {
  const provider = getCurrentProvider(ctx) ?? "";
  const model = getCurrentModel(ctx);
  const baseUrl = getCurrentBaseUrl(ctx);
  const apiKey = getApiKey(provider);
  const copilotAuth = provider === "github-copilot" ? getCopilotAuth() : undefined;
  const cap = PROVIDERS[provider];

  if (apiFamilyModel) {
    try {
      return { text: await configuredApiSearch(query, apiFamilyModel, ctx, signal) };
    } catch {
      return { text: await ddgSearch(query, signal), nativeError: "request failed" };
    }
  }

  // claude-bridge uses the `claude` CLI's own subscription auth, so it doesn't
  // need an api_key in pi's auth.json.
  const hasAuth =
    !!apiKey || !!copilotAuth || provider === "claude-bridge" || provider === "ollama";
  if (cap?.nativeSearch && hasAuth) {
    try {
      switch (provider) {
        case "zai":
          return { text: await zaiSearch(query, apiKey!, signal) };
        case "google":
          return { text: await googleSearch(query, model, apiKey!, signal) };
        case "openai":
          return {
            text: await openaiSearch(query, model, { apiKey: apiKey! }, signal),
          };
        case "xai":
          return { text: await xaiSearch(query, model, apiKey!, signal) };
        case "anthropic":
          return {
            text: await anthropicSearch(
              query,
              model,
              { apiKey: apiKey!, baseUrl },
              signal,
            ),
          };
        case "ollama":
          return { text: await ollamaSearch(query, signal) };
        case "ollama-cloud":
          return { text: await ollamaCloudSearch(query, apiKey!, signal) };
        case "claude-bridge":
          return { text: await claudeBridgeSearch(query, signal) };
        case "github-copilot":
          return { text: await copilotSearch(query, copilotAuth!, signal) };
      }
    } catch {
      return { text: await ddgSearch(query, signal), nativeError: "request failed" };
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
      "Search the web. Uses native provider search when available, including configured OpenAI Responses and Anthropic Messages models. Falls back to DuckDuckGo.",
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
      const cap = PROVIDERS[provider];
      const apiFamilyModel = getApiFamilySearchModel(ctx);
      const hasNative =
        !!apiFamilyModel ||
        (!!cap?.nativeSearch &&
          (!!getApiKey(provider) ||
            (provider === "github-copilot" && !!getCopilotAuth()) ||
            provider === "claude-bridge" ||
            provider === "ollama"));
      onUpdate?.({
        content: [
          {
            type: "text" as const,
            text: `Searching${hasNative ? " (native)" : " (DuckDuckGo)"}: "${params.query}"...`,
          },
        ],
      });
      try {
        const { text, nativeError } = await doSearch(
          params.query,
          ctx,
          signal,
          apiFamilyModel,
        );
        const out = nativeError
          ? `> Native failed (${nativeError.slice(0, 80)}), used DuckDuckGo.\n\n${text}`
          : text;
        return {
          content: [{ type: "text" as const, text: out }],
          details: {
            query: params.query,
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
      const useNative = !!cap?.nativeFetch && (provider === "claude-bridge" || provider === "ollama" || provider === "ollama-cloud");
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
            if (provider === "ollama") {
              text = await ollamaFetch(params.url, signal);
            } else if (provider === "ollama-cloud") {
              const fetchApiKey = getApiKey(provider);
              text = await ollamaCloudFetch(params.url, fetchApiKey!, signal);
            } else {
              text = await claudeBridgeFetch(params.url, signal);
            }
          } catch (err: any) {
            nativeError = err.message;
            try {
              text = await httpFetch(params.url, signal);
            } catch (_fetchErr: any) {
              // If native AND HTTP both fail, throw the original native error
              throw new Error(nativeError);
            }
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
        description: `search: ${cap.nativeSearch ? `native (${id === "zai" ? "MCP" : id === "anthropic" ? "web_search server tool" : id === "ollama" ? "experimental API" : id === "ollama-cloud" ? "cloud API" : `model: ${id === currentProvider ? currentModel : "?"}`})` : "duckduckgo"} | key: ${hasCredentials(id) ? "yes" : "no"}`,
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
    const cap = provider ? PROVIDERS[provider] : undefined;
    const apiFamilyModel = getApiFamilySearchModel(ctx);
    const hasAuth =
      (ctx.model ? ctx.modelRegistry.hasConfiguredAuth(ctx.model) : false) ||
      hasCredentials(provider ?? "");
    const native = apiFamilyModel
      ? "compatible API"
      : cap?.nativeSearch
        ? "provider"
        : "no";
    ctx.ui.notify(
      [
        `Extension: ${config.enabled ? "enabled" : "disabled"}`,
        `Search: ${config.searchEnabled ? "enabled" : "disabled"} | Fetch: ${config.fetchEnabled ? "enabled" : "disabled"}`,
        ``,
        `Provider: ${cap?.name ?? (provider ? "Custom provider" : "?")} ${hasAuth ? "✓" : "✗"}`,
        `Model: ${cap ? model || "?" : provider ? "configured model" : "?"}`,
        `Native: ${native} | Fallback: DuckDuckGo`,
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
    const apiFamilyModel = getApiFamilySearchModel(ctx);
    let m = "ddg";
    if (apiFamilyModel) {
      m = "native:api";
    } else if (cap?.nativeSearch && hasCredentials(p ?? "")) {
      switch (p) {
        case "zai":
          m = "native:mcp";
          break;
        case "claude-bridge":
          m = "native:cc-sdk";
          break;
        case "ollama":
          m = "native:ollama";
          break;
        case "ollama-cloud":
          m = "native:ollama-cloud";
          break;
        default:
          m = `native:${model || "?"}`;
      }
    }
    let fetchBackend = "fetch";
    if (cap?.nativeFetch && hasCredentials(p ?? "")) {
      if (p === "claude-bridge") fetchBackend = "fetch:cc-sdk";
      else if (p === "ollama") fetchBackend = "fetch:ollama";
      else if (p === "ollama-cloud") fetchBackend = "fetch:ollama-cloud";
    }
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
