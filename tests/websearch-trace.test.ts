import assert from "node:assert/strict";
import test from "node:test";
import { ToolRegistry } from "../src/core/agent";
import { SessionLog } from "../src/core/session";
import { PluginRegistry } from "../src/core/plugins/providers/deepseek";
import { createWebSearchPlugin } from "../src/core/websearch";
import type { WebSearchService } from "../src/core/websearch";

test("web_search plugin records detailed trace events", async () => {
  const events: string[] = [];
  let receivedOptions: Record<string, unknown> = {};
  const fakeService = {
    name: "bing",
    async search(query: string, options: Record<string, unknown>) {
      receivedOptions = options;
      return {
        query,
        provider: "bing",
        results: [{ title: "Example", url: "https://example.com", snippet: "snippet" }]
      };
    }
  } as unknown as WebSearchService;

  const tools = new ToolRegistry();
  const session = new SessionLog({ cwd: "/tmp" });
  const registry = new PluginRegistry(session, tools);
  await registry.setup([
    createWebSearchPlugin({
      service: fakeService,
      onTrace: (type) => events.push(type)
    })
  ]);

  const result = await tools.execute(
    {
      id: "search-1",
      name: "web_search",
      arguments: {
        query: "test",
        maxResults: 7,
        topic: "news",
        includeContent: true,
        crossCheck: true
      }
    },
    { sessionId: session.id, signal: new AbortController().signal }
  );

  assert.equal(result.isError, false);
  assert.equal(receivedOptions.limit, 7);
  assert.equal(receivedOptions.topic, "news");
  assert.equal(receivedOptions.includeContent, true);
  assert.equal(receivedOptions.crossCheck, true);
  assert.deepEqual(events, [
    "websearch/start",
    "websearch/provider",
    "websearch/request",
    "websearch/response"
  ]);
  await registry.dispose();
});

test("web_search plugin hides provider answers unless explicitly enabled", async () => {
  const received: Array<Record<string, unknown>> = [];
  const fakeService = {
    name: "tavily",
    async search(query: string, options: Record<string, unknown>) {
      received.push(options);
      return {
        query,
        provider: "tavily",
        results: [{ title: "Example", url: "https://example.com", snippet: "snippet" }],
        answer: "unverified provider answer"
      };
    }
  } as unknown as WebSearchService;

  const tools = new ToolRegistry();
  const session = new SessionLog({ cwd: "/tmp" });
  const registry = new PluginRegistry(session, tools);
  await registry.setup([createWebSearchPlugin({ service: fakeService })]);
  const hidden = await tools.execute(
    { id: "search-answer-hidden", name: "web_search", arguments: { query: "test" } },
    { sessionId: session.id, signal: new AbortController().signal }
  );
  assert.equal(received[0]?.includeAnswer, false);
  assert.equal(hidden.isError, false);
  const hiddenPayload = JSON.parse(hidden.content) as Record<string, unknown>;
  assert.equal("answer" in hiddenPayload, false);
  await registry.dispose();

  const allowedTools = new ToolRegistry();
  const allowedRegistry = new PluginRegistry(session, allowedTools);
  await allowedRegistry.setup([
    createWebSearchPlugin({ service: fakeService, allowAnswer: true })
  ]);
  const allowed = await allowedTools.execute(
    { id: "search-answer-allowed", name: "web_search", arguments: { query: "test" } },
    { sessionId: session.id, signal: new AbortController().signal }
  );
  assert.equal(received[1]?.includeAnswer, true);
  const allowedPayload = JSON.parse(allowed.content) as { answer?: string };
  assert.equal(allowedPayload.answer, "unverified provider answer");
  await allowedRegistry.dispose();
});

test("web_search plugin exposes cross-check results and trace summary", async () => {
  const traceData: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const fakeService = {
    name: "bing,firecrawl",
    async search(query: string) {
      return {
        query,
        provider: "bing",
        results: [
          { title: "Example", url: "https://example.com", snippet: "snippet" },
          { title: "Second", url: "https://example.com/2", snippet: "two" }
        ],
        crossCheck: {
          provider: "firecrawl",
          reason: "requested",
          results: [
            { title: "Verify", url: "https://example.com/verify", snippet: "verify" }
          ]
        }
      };
    }
  } as unknown as WebSearchService;

  const tools = new ToolRegistry();
  const session = new SessionLog({ cwd: "/tmp" });
  const registry = new PluginRegistry(session, tools);
  await registry.setup([
    createWebSearchPlugin({
      service: fakeService,
      onTrace: (type, data) => traceData.push({ type, data })
    })
  ]);

  const result = await tools.execute(
    {
      id: "search-cross-check",
      name: "web_search",
      arguments: { query: "test", crossCheck: true }
    },
    { sessionId: session.id, signal: new AbortController().signal }
  );

  assert.equal(result.isError, false);
  const payload = JSON.parse(result.content) as {
    crossCheck?: { provider?: string; results?: unknown[] };
  };
  assert.equal(payload.crossCheck?.provider, "firecrawl");
  assert.equal(payload.crossCheck?.results?.length, 1);
  const responseTrace = traceData.find(
    (entry) => entry.type === "websearch/response"
  );
  assert.deepEqual(responseTrace?.data?.crossCheck, {
    provider: "firecrawl",
    results: 1,
    reason: "requested"
  });
  await registry.dispose();
});

test("web_search plugin applies bench defaults, caps, and snippet-only mode", async () => {
  const received: Array<Record<string, unknown>> = [];
  const fakeService = {
    name: "bing",
    async search(query: string, options: Record<string, unknown>) {
      received.push(options);
      return {
        query,
        provider: "bing",
        results: [
          {
            title: "Example",
            url: "https://example.com",
            snippet: "长".repeat(2_000)
          }
        ]
      };
    }
  } as unknown as WebSearchService;

  const tools = new ToolRegistry();
  const session = new SessionLog({ cwd: "/tmp" });
  const registry = new PluginRegistry(session, tools);
  await registry.setup([
    createWebSearchPlugin({
      service: fakeService,
      defaultMaxResults: 4,
      maxResultsLimit: 8,
      maxResultChars: 500,
      allowContent: false
    })
  ]);

  const run = (args: Record<string, unknown>) =>
    tools.execute(
      { id: `search-${received.length}`, name: "web_search", arguments: args },
      { sessionId: session.id, signal: new AbortController().signal }
    );

  const first = await run({ query: "test" });
  assert.equal(received[0]?.limit, 4);
  assert.equal(received[0]?.includeContent, false);
  assert.ok(first.content.length <= 530, `result not capped: ${first.content.length}`);
  const firstPayload = JSON.parse(first.content) as {
    results: Array<{ snippet: string }>;
  };
  assert.match(firstPayload.results[0]?.snippet ?? "", /\.\.\.\[truncated\]/);

  await run({ query: "test", maxResults: 50, includeContent: true });
  assert.equal(received[1]?.limit, 8);
  assert.equal(received[1]?.includeContent, false);

  await registry.dispose();
});

test("web_search truncation keeps valid JSON and cross-check results", async () => {
  const fakeService = {
    name: "tavily,serper",
    async search(query: string) {
      return {
        query,
        provider: "tavily",
        results: Array.from({ length: 4 }, (_, index) => ({
          title: `Primary ${index}`,
          url: `https://example.com/${index}`,
          snippet: "甲".repeat(1_500)
        })),
        crossCheck: {
          provider: "serper",
          reason: "requested",
          results: [
            {
              title: "Cross-check evidence",
              url: "https://example.com/verify",
              snippet: "乙".repeat(1_500)
            }
          ]
        }
      };
    }
  } as unknown as WebSearchService;

  const tools = new ToolRegistry();
  const session = new SessionLog({ cwd: "/tmp" });
  const registry = new PluginRegistry(session, tools);
  await registry.setup([
    createWebSearchPlugin({
      service: fakeService,
      maxResultChars: 1_500,
      allowContent: false
    })
  ]);

  const result = await tools.execute(
    {
      id: "search-cross-check-truncated",
      name: "web_search",
      arguments: { query: "test", crossCheck: true }
    },
    { sessionId: session.id, signal: new AbortController().signal }
  );

  assert.equal(result.isError, false);
  assert.ok(result.content.length <= 1_500);
  const payload = JSON.parse(result.content) as {
    results: unknown[];
    crossCheck?: { provider?: string; results?: Array<{ title: string }> };
  };
  assert.equal(payload.results.length, 4);
  assert.equal(payload.crossCheck?.provider, "serper");
  assert.equal(payload.crossCheck?.results?.[0]?.title, "Cross-check evidence");
  await registry.dispose();
});
