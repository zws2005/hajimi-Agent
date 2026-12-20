import assert from "node:assert/strict";
import test from "node:test";
import { ToolRegistry } from "../src/core/agent";
import {
  createImageReadPlugin,
  ImageReader
} from "../src/core/image-read";
import { PluginRegistry } from "../src/core/plugins/providers/deepseek";
import { SessionLog } from "../src/core/session";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d
]);

test("image_read downloads image, sends vision request, and returns analysis", async () => {
  const originalFetch = globalThis.fetch;
  const imageRequests: Array<{ url: string; referer: string | null }> = [];
  let modelBody: Record<string, unknown> = {};
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (url === "https://cdn.example.com/chart.png") {
      const headers = new Headers(init?.headers);
      imageRequests.push({
        url,
        referer: headers.get("referer")
      });
      return new Response(PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png" }
      });
    }
    if (url === "https://api.example.com/v1/chat/completions") {
      modelBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "图中数值为 42，单位是万元。" } }],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const reader = new ImageReader({
      apiKey: "vision-test",
      baseUrl: "https://api.example.com/v1",
      model: "vision-test-model"
    });
    const result = await reader.read({
      url: "https://cdn.example.com/chart.png",
      question: "图中的数值是多少？",
      referer: "https://example.com/article"
    });
    assert.equal(result.contentType, "image/png");
    assert.equal(result.bytes, PNG_BYTES.length);
    assert.match(result.analysis, /42/);
    assert.equal(imageRequests.length, 1);
    assert.equal(imageRequests[0]?.referer, "https://example.com/article");
    assert.equal(modelBody.model, "vision-test-model");
    const messages = modelBody.messages as Array<{
      role: string;
      content: unknown;
    }>;
    const userMessage = messages.find((message) => message.role === "user");
    assert.ok(Array.isArray(userMessage?.content));
    const parts = userMessage.content as Array<Record<string, unknown>>;
    const textPart = parts.find((part) => part.type === "text");
    assert.match(String(textPart?.text), /图中的数值是多少/);
    const imagePart = parts.find((part) => part.type === "image_url");
    const imageUrl = (imagePart?.image_url as { url?: string } | undefined)?.url;
    assert.match(imageUrl ?? "", /^data:image\/png;base64,/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("image_read retries transient image download failures", async () => {
  const originalFetch = globalThis.fetch;
  let imageAttempts = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://cdn.example.com/flaky.png") {
      imageAttempts += 1;
      if (imageAttempts === 1) throw new TypeError("fetch failed");
      return new Response(PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png" }
      });
    }
    if (url === "https://api.example.com/v1/chat/completions") {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "retry success" } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const reader = new ImageReader({
      apiKey: "vision-test",
      baseUrl: "https://api.example.com/v1",
      model: "vision-test-model"
    });
    const result = await reader.read({ url: "https://cdn.example.com/flaky.png" });
    assert.equal(imageAttempts, 2);
    assert.equal(result.analysis, "retry success");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("image_read condenses reasoning-only vision replies into a final answer", async () => {
  const originalFetch = globalThis.fetch;
  let modelCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://cdn.example.com/chart.png") {
      return new Response(PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png" }
      });
    }
    if (url === "https://api.example.com/v1/chat/completions") {
      modelCalls += 1;
      if (modelCalls === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  reasoning_content: "橙线在 epoch 2 和 6 高于蓝线，x=1 两线重合。"
                }
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "第 2、6 个 epoch。" } }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const reader = new ImageReader({
      apiKey: "vision-test",
      baseUrl: "https://api.example.com/v1",
      model: "vision-test-model"
    });
    const result = await reader.read({
      url: "https://cdn.example.com/chart.png",
      question: "哪些 epoch 橙线高于蓝线？"
    });
    assert.equal(modelCalls, 2);
    assert.equal(result.analysis, "第 2、6 个 epoch。");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("image_read falls back to reasoning content when finalization fails", async () => {
  const originalFetch = globalThis.fetch;
  let modelCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://cdn.example.com/chart.png") {
      return new Response(PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png" }
      });
    }
    if (url === "https://api.example.com/v1/chat/completions") {
      modelCalls += 1;
      if (modelCalls === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  reasoning_content: "橙线在 epoch 2 和 6 高于蓝线。"
                }
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("error", { status: 400 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const reader = new ImageReader({
      apiKey: "vision-test",
      baseUrl: "https://api.example.com/v1",
      model: "vision-test-model"
    });
    const result = await reader.read({
      url: "https://cdn.example.com/chart.png",
      question: "哪些 epoch 橙线高于蓝线？"
    });
    assert.equal(modelCalls, 2);
    assert.match(result.analysis, /epoch 2 和 6/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("image_read retries without referer when image host rejects referer", async () => {
  const originalFetch = globalThis.fetch;
  let imageAttempts = 0;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (url === "https://cdn.example.com/blocked.png") {
      imageAttempts += 1;
      const headers = new Headers(init?.headers);
      if (headers.get("referer")) {
        return new Response("forbidden", { status: 403 });
      }
      return new Response(PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png" }
      });
    }
    if (url === "https://api.example.com/v1/chat/completions") {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "retry ok" } }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const reader = new ImageReader({
      apiKey: "vision-test",
      baseUrl: "https://api.example.com/v1",
      model: "vision-test-model"
    });
    const result = await reader.read({
      url: "https://cdn.example.com/blocked.png",
      referer: "https://example.com/article"
    });
    assert.equal(imageAttempts, 2);
    assert.equal(result.analysis, "retry ok");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("image-read plugin registers image_read tool when configured", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://cdn.example.com/chart.png") {
      return new Response(PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png" }
      });
    }
    if (url === "http://127.0.0.1:9/v1/chat/completions") {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "识别结果：ABC 123" } }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const reader = new ImageReader({
      apiKey: "vision-test",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "vision-test-model"
    });
    const tools = new ToolRegistry();
    const plugins = new PluginRegistry(new SessionLog(), tools);
    await plugins.setup([createImageReadPlugin({ reader })]);
    try {
      assert.ok(tools.schemas().some((schema) => schema.name === "image_read"));
      const result = await tools.execute(
        {
          id: "image-1",
          name: "image_read",
          arguments: {
            url: "https://cdn.example.com/chart.png",
            question: "读取图中文字"
          }
        },
        { sessionId: "test", signal: new AbortController().signal }
      );
      assert.equal(result.isError, false);
      assert.match(result.content, /ABC 123/);
    } finally {
      await plugins.dispose();
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("image-read plugin skips registration when no vision model is configured", async () => {
  const tools = new ToolRegistry();
  const plugins = new PluginRegistry(new SessionLog(), tools);
  await plugins.setup([createImageReadPlugin({ env: {} })]);
  try {
    assert.equal(
      tools.schemas().some((schema) => schema.name === "image_read"),
      false
    );
  } finally {
    await plugins.dispose();
  }
});
