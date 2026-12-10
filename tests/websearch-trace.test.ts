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
        includeContent: true
      }
    },
    { sessionId: session.id, signal: new AbortController().signal }
  );

  assert.equal(result.isError, false);
  assert.equal(receivedOptions.limit, 7);
  assert.equal(receivedOptions.topic, "news");
  assert.equal(receivedOptions.includeContent, true);
  assert.deepEqual(events, [
    "websearch/start",
    "websearch/provider",
    "websearch/request",
    "websearch/response"
  ]);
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

  await run({ query: "test", maxResults: 50, includeContent: true });
  assert.equal(received[1]?.limit, 8);
  assert.equal(received[1]?.includeContent, false);

  await registry.dispose();
});
