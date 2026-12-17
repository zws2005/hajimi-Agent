import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAiCompatibleProvider } from "../src/core/llm/openai-compatible";

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}

function provider(baseUrl: string) {
  return new OpenAiCompatibleProvider({
    name: "test",
    apiKey: "test-key",
    baseUrl,
    model: "test-model",
    maxAttempts: 2,
    attemptTimeoutMs: 1_000,
    retryDelayMs: 1
  });
}

const request = {
  messages: [{ role: "user" as const, content: "hi" }],
  tools: [],
  signal: new AbortController().signal
};

test("parses DSML tool calls returned as content", async () => {
  const content =
    "<｜DSML｜ calls>\n" +
    '<｜DSML｜ invoke name="web_search">\n' +
    '<｜DSML｜ parameter name="query" string="true">BIPM ronna quecto</｜DSML｜ parameter>\n' +
    "</｜DSML｜ invoke>\n" +
    "</｜DSML｜ calls>";
  const server = await startServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  try {
    const response = await provider(server.baseUrl).complete(request);
    assert.equal(response.content, "");
    assert.deepEqual(response.toolCalls, [
      {
        id: "dsml_call_1",
        name: "web_search",
        arguments: { query: "BIPM ronna quecto" }
      }
    ]);
  } finally {
    await server.close();
  }
});

test("parses doubled-bar DSML blocks and keeps surrounding text", async () => {
  const content =
    "先查一下。\n" +
    "<｜｜DSML｜｜ calls>\n" +
    '<｜｜DSML｜｜ invoke name="web_search">\n' +
    '<｜｜DSML｜｜ parameter name="query" string="true">RFC 4 Network Timetable</｜｜DSML｜｜ parameter>\n' +
    "</｜｜DSML｜｜ invoke>\n" +
    '<｜｜DSML｜｜ invoke name="web_fetch">\n' +
    '<｜｜DSML｜｜ parameter name="url" string="true">https://example.org</｜｜DSML｜｜ parameter>\n' +
    "</｜｜DSML｜｜ invoke>\n" +
    "</｜｜DSML｜｜ calls>";
  const server = await startServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  try {
    const response = await provider(server.baseUrl).complete(request);
    assert.equal(response.content, "先查一下。");
    assert.deepEqual(
      response.toolCalls.map((call) => [call.name, call.arguments]),
      [
        ["web_search", { query: "RFC 4 Network Timetable" }],
        ["web_fetch", { url: "https://example.org" }]
      ]
    );
  } finally {
    await server.close();
  }
});
