import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { getAgentDir } from "@mariozechner/pi-coding-agent";

// ─── ZAI MCP Web Search ──────────────────────────────────────────────────────

interface McpSession {
  sessionId: string;
}

async function mcpInit(
  apiKey: string,
  mcpUrl: string,
  signal?: AbortSignal,
): Promise<McpSession> {
  const res = await fetch(mcpUrl, {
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
    throw new Error(
      `ZAI MCP init ${res.status}: ${(await res.text()).slice(0, 200)}`,
    );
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
  mcpUrl: string,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(mcpUrl, {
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

export async function zaiSearch(
  query: string,
  apiKey: string,
  mcpUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  const session = await mcpInit(apiKey, mcpUrl, signal);
  const result = (await mcpCall(
    session,
    apiKey,
    "tools/call",
    {
      name: "web_search_prime",
      arguments: { search_query: query },
    },
    2,
    mcpUrl,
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

export async function anthropicSearch(
  query: string,
  model: string,
  apiKey: string,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  const url = baseUrl
    ? `${baseUrl.replace(/\/+$/, "")}/v1/messages`
    : "https://api.anthropic.com/v1/messages";
  const res = await fetch(url, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 4096,
      messages: [{ role: "user", content: query }],
      tools: [{ type: "web_search_20250305", name: "web_search" }],
    }),
  });
  if (!res.ok)
    throw new Error(
      `Anthropic ${res.status}: ${(await res.text()).slice(0, 200)}`,
    );
  const data = (await res.json()) as any;

  const parts: string[] = [];
  const sources: { title: string; url: string }[] = [];

  for (const block of data.content || []) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "web_search_tool_result") {
      for (const result of block.content || []) {
        if (result.type === "web_search_result") {
          sources.push({ title: result.title || "", url: result.url || "" });
        }
      }
    } else if (block.type === "text" && block.citations) {
      for (const cit of block.citations || []) {
        if (cit.type === "web_search_result_location") {
          sources.push({ title: cit.title || "", url: cit.url || "" });
        }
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

export async function googleSearch(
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
    throw new Error(
      `Google ${res.status}: ${(await res.text()).slice(0, 200)}`,
    );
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

export async function openaiSearch(
  query: string,
  model: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      tools: [{ type: "web_search" }],
      input: query,
    }),
  });
  if (!res.ok)
    throw new Error(
      `OpenAI ${res.status}: ${(await res.text()).slice(0, 200)}`,
    );
  const data = (await res.json()) as any;
  const parts: string[] = [];
  for (const item of data.output || []) {
    if (item.type === "message" && item.content?.[0]?.text) {
      parts.push(item.content[0].text);
      const urls =
        item.content[0].annotations
          ?.filter((a: any) => a.type === "url_citation")
          .map((a: any) => `- [${a.title}](${a.url})`) || [];
      if (urls.length) {
        parts.push("\n## Sources:");
        parts.push(...urls.slice(0, 8));
      }
    }
  }
  return parts.join("\n") || "No results found.";
}

export async function xaiSearch(
  query: string,
  model: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch("https://api.x.ai/v1/responses", {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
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

export async function claudeBridgeSearch(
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

export async function claudeBridgeFetch(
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

export async function ddgSearch(
  query: string,
  signal?: AbortSignal,
): Promise<string> {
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
  const tr =
    /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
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
