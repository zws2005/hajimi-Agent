import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAiCompatibleProvider } from "../src/core/llm/openai-compatible";

interface ServerHandle {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<ServerHandle> {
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

function provider(baseUrl: string, overrides: Partial<ConstructorParameters<typeof OpenAiCompatibleProvider>[0]> = {}) {
  return new OpenAiCompatibleProvider({
    name: "test",
    apiKey: "test-key",
    baseUrl,
    model: "test-model",
    maxAttempts: 2,
    attemptTimeoutMs: 1_000,
    retryDelayMs: 1,
    ...overrides
  });
}

const request = {
  messages: [{ role: "user" as const, content: "hi" }],
  tools: [],
  signal: new AbortController().signal
};

test("retries a transient 502 and returns the next response", async () => {
  let calls = 0;
  const retries: string[] = [];
  const server = await startServer((_req, res) => {
    calls++;
    if (calls === 1) {
      res.writeHead(502).end("");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
  });
  try {
    const llm = provider(server.baseUrl, {
      onRetry: (info) => retries.push(`${info.attempt}/${info.maxAttempts}:${info.status}`)
    });
    const response = await llm.complete(request);
    assert.equal(response.content, "ok");
    assert.equal(calls, 2);
    assert.deepEqual(retries, ["2/2:502"]);
  } finally {
    await server.close();
  }
});

test("does not retry a non-retryable 400", async () => {
  let calls = 0;
  const server = await startServer((_req, res) => {
    calls++;
    res.writeHead(400).end("bad request");
  });
  try {
    await assert.rejects(provider(server.baseUrl).complete(request), /HTTP 400: bad request/);
    assert.equal(calls, 1);
  } finally {
    await server.close();
  }
});

test("times out a hung attempt and retries", async () => {
  let calls = 0;
  const server = await startServer(() => {
    calls++;
  });
  try {
    const llm = provider(server.baseUrl, { attemptTimeoutMs: 50, maxAttempts: 2 });
    await assert.rejects(llm.complete(request));
    assert.equal(calls, 2);
  } finally {
    await server.close();
  }
});

test("gives up after exhausting retryable failures", async () => {
  let calls = 0;
  const server = await startServer((_req, res) => {
    calls++;
    res.writeHead(503).end("unavailable");
  });
  try {
    await assert.rejects(provider(server.baseUrl).complete(request), /HTTP 503/);
    assert.equal(calls, 2);
  } finally {
    await server.close();
  }
});

test("sends image attachments as multimodal content parts", async () => {
  let received: { messages?: Array<{ content?: unknown }> } = {};
  const server = await startServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      received = JSON.parse(raw) as typeof received;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "浅粉色" } }] }));
    });
  });
  try {
    const response = await provider(server.baseUrl).complete({
      messages: [
        {
          role: "user",
          content: "图片是什么颜色？",
          images: ["data:image/png;base64,iVBORw0KGgo="]
        }
      ],
      tools: [],
      signal: new AbortController().signal
    });
    assert.equal(response.content, "浅粉色");
    assert.deepEqual(received.messages?.[0]?.content, [
      { type: "text", text: "图片是什么颜色？" },
      {
        type: "image_url",
        image_url: { url: "data:image/png;base64,iVBORw0KGgo=" }
      }
    ]);
  } finally {
    await server.close();
  }
});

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
