import assert from "node:assert/strict";
import test from "node:test";
import { doSearch } from "../extensions/index.ts";

const GLOBAL_MCP_URL = "https://api.z.ai/api/mcp/web_search_prime/mcp";
const CHINA_MCP_URL = "https://open.bigmodel.cn/api/mcp/web_search_prime/mcp";

test("routes global and China Coding Plan searches to their own MCP endpoints", async () => {
  const originalFetch = globalThis.fetch;
  const originalGlobalKey = process.env.ZAI_API_KEY;
  const originalChinaKey = process.env.ZAI_CODING_CN_API_KEY;
  const calls: { url: string; init?: RequestInit }[] = [];

  process.env.ZAI_API_KEY = "global-key";
  process.env.ZAI_CODING_CN_API_KEY = "china-key";
  globalThis.fetch = async (input, init) => {
    calls.push({ url: input.toString(), init });
    if (calls.length % 2 === 1) {
      return new Response(null, {
        status: 200,
        headers: { "Mcp-Session-Id": `session-${calls.length}` },
      });
    }

    const result = {
      jsonrpc: "2.0",
      id: 2,
      result: {
        content: [
          {
            text: JSON.stringify([
              {
                title: "Result",
                link: "https://example.com",
                content: "Snippet",
                refer: "example.com",
              },
            ]),
          },
        ],
      },
    };
    return new Response(`data: ${JSON.stringify(result)}\n\n`, { status: 200 });
  };

  try {
    const globalResult = await doSearch("global query", "zai", "", "");
    const chinaResult = await doSearch("China query", "zai-coding-cn", "", "");

    assert.match(globalResult.text, /Result/);
    assert.match(chinaResult.text, /Result/);
    assert.deepEqual(
      calls.map(({ url }) => url),
      [GLOBAL_MCP_URL, GLOBAL_MCP_URL, CHINA_MCP_URL, CHINA_MCP_URL],
    );
    assert.deepEqual(
      calls.map(({ init }) => new Headers(init?.headers).get("Authorization")),
      [
        "Bearer global-key",
        "Bearer global-key",
        "Bearer china-key",
        "Bearer china-key",
      ],
    );
    for (const call of calls.filter((_, index) => index % 2 === 1)) {
      const body = JSON.parse(call.init?.body as string);
      assert.equal(body.params.name, "web_search_prime");
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalGlobalKey === undefined) delete process.env.ZAI_API_KEY;
    else process.env.ZAI_API_KEY = originalGlobalKey;
    if (originalChinaKey === undefined)
      delete process.env.ZAI_CODING_CN_API_KEY;
    else process.env.ZAI_CODING_CN_API_KEY = originalChinaKey;
  }
});
