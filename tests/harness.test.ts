import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentLoop } from "../src/core/agent-loop";
import { ToolRegistry } from "../src/core/agent";
import type { ToolMemoryAdvice } from "../src/core/agent/types";
import { SessionLog } from "../src/core/session";
import type { AgentPlugin } from "../src/core/plugins/providers/deepseek";
import type { ChatMessage, LlmProvider, LlmRequest, LlmResponse, ToolCall } from "../src/core/llm";

class MockProvider implements LlmProvider {
  readonly name = "mock";
  calls = 0;

  async complete(request: LlmRequest): Promise<LlmResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      assert.equal(request.tools[0]?.name, "echo");
      return {
        content: "",
        toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "hello" } }]
      };
    }
    assert.ok(request.messages.some((message) => message.role === "tool"));
    return { content: "finished", toolCalls: [] };
  }
}

test("agent loop runs model -> tool -> model and persists a session", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-test-"));
  try {
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });
    const provider = new MockProvider();
    const loop = new AgentLoop({ provider, tools, maxSteps: 3, sessionDirectory: directory });
    const result = await loop.run("run echo");
    assert.equal(result.output, "finished");
    assert.equal(result.steps, 2);
    assert.equal(provider.calls, 2);
    assert.ok(existsSync(result.logPath));
    assert.deepEqual(
      result.session.records.map((record) => record.type),
      [
        "session/created",
        "turn/start",
        "user/message",
        "assistant/message",
        "tool/call",
        "tool/result",
        "assistant/message",
        "turn/end"
      ]
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop requires at least one tool call when minToolCalls is set", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-min-tools-test-"));
  try {
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });
    let calls = 0;
    const provider: LlmProvider = {
      name: "min-tools",
      async complete(request) {
        calls += 1;
        if (calls === 1) {
          return { content: "direct answer", toolCalls: [] };
        }
        if (calls === 2) {
          assert.ok(
            request.messages.some(
              (message) =>
                message.role === "user" &&
                message.content.includes("必须至少调用一次工具")
            )
          );
          return {
            content: "",
            toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "hello" } }]
          };
        }
        return { content: "finished", toolCalls: [] };
      }
    };
    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      minToolCalls: 1,
      sessionDirectory: directory
    }).run("run echo");
    assert.equal(result.output, "finished");
    assert.equal(calls, 3);
    assert.equal(result.steps, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop carries prior conversation into follow-up runs", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-history-test-"));
  try {
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      name: "history",
      async complete(request) {
        requests.push({ ...request, messages: [...request.messages] });
        return { content: `answer ${requests.length}`, toolCalls: [] };
      }
    };
    const tools = new ToolRegistry();

    const first = await new AgentLoop({
      provider,
      tools,
      sessionDirectory: directory
    }).run("first question");
    assert.deepEqual(
      first.messages.map((message) => message.role),
      ["system", "user", "assistant"]
    );

    const second = await new AgentLoop({
      provider,
      tools,
      sessionDirectory: directory,
      history: first.messages
    }).run("second question");
    assert.deepEqual(
      second.messages.map((message) => message.role),
      ["system", "user", "assistant", "user", "assistant"]
    );
    assert.deepEqual(
      requests[1]?.messages.slice(1).map((message) => message.content),
      ["first question", "answer 1", "second question"]
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("agent loop trims old history at turn boundaries to fit the context budget", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-budget-test-"));
  try {
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      name: "budget",
      async complete(request) {
        requests.push({ ...request, messages: [...request.messages] });
        return { content: "budget answer", toolCalls: [] };
      }
    };
    const oldText = "旧".repeat(120);
    const history: ChatMessage[] = [
      { role: "user", content: `旧问题 ${oldText}` },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "old-call", name: "echo", arguments: { text: oldText } }]
      },
      { role: "tool", content: "旧结果", toolCallId: "old-call", name: "echo" },
      { role: "assistant", content: "旧回答" },
      { role: "user", content: "最近的问题" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "recent-call", name: "echo", arguments: { text: "最近" } }]
      },
      { role: "tool", content: "最近的结果", toolCallId: "recent-call", name: "echo" },
      { role: "assistant", content: "最近的回答" }
    ];

    const result = await new AgentLoop({
      provider,
      tools: new ToolRegistry(),
      sessionDirectory: directory,
      history,
      historyCharBudget: 120
    }).run("新的问题");

    const sent = requests[0]!.messages;
    assert.deepEqual(
      sent.map((message) => message.role),
      ["system", "user", "assistant", "tool", "assistant", "user"]
    );
    assert.equal(sent[1]?.content, "最近的问题");
    assert.equal(sent[2]?.toolCalls?.[0]?.id, "recent-call");
    assert.equal(sent[3]?.toolCallId, "recent-call");
    assert.equal(sent[4]?.content, "最近的回答");
    assert.equal(sent[5]?.content, "新的问题");
    assert.match(sent[0]?.content ?? "", /已省略 4 条较早的对话消息/);
    assert.deepEqual(
      result.messages.map((message) => message.role),
      ["system", "user", "assistant", "tool", "assistant", "user", "assistant"]
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("agent loop asks for a final summary when it reaches the maximum steps", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-max-steps-test-"));
  try {
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      name: "bounded",
      async complete(request) {
        requests.push({ ...request, messages: [...request.messages] });
        if (request.tools.length === 0) {
          return { content: "基于已收集结果的总结", toolCalls: [] };
        }
        return {
          content: "",
          toolCalls: [
            { id: `call-${requests.length}`, name: "echo", arguments: { text: "hello" } }
          ]
        };
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 2,
      sessionDirectory: directory
    }).run("keep calling tools");

    assert.equal(result.output, "基于已收集结果的总结");
    assert.equal(result.steps, 2);
    assert.equal(requests.length, 3);
    assert.equal(requests[2]?.tools.length, 0);
    assert.ok(
      !requests[0]!.messages.some((message) =>
        (message.content ?? "").includes("进度提示")
      )
    );
    assert.match(
      requests[1]!.messages[requests[1]!.messages.length - 1]?.content ?? "",
      /进度提示：这是最后一轮可用工具/
    );
    const summaryMessages = requests[2]!.messages;
    assert.match(
      summaryMessages[summaryMessages.length - 1]?.content ?? "",
      /已达到工具调用步数上限/
    );
    assert.ok(summaryMessages.some((message) => message.role === "tool"));
    assert.equal(
      result.session.records[result.session.records.length - 1]?.type,
      "turn/end"
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("agent loop stops at the tool-call budget and forces a final answer", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-tool-budget-test-"));
  const requests: LlmRequest[] = [];
  try {
    const provider: LlmProvider = {
      name: "tool-budget",
      async complete(request) {
        requests.push(request);
        if (request.tools.length === 0) {
          return { content: "预算用完后的总结", toolCalls: [] };
        }
        return {
          content: "",
          toolCalls: [
            { id: `call-${requests.length}-a`, name: "echo", arguments: { text: "a" } },
            { id: `call-${requests.length}-b`, name: "echo", arguments: { text: "b" } }
          ]
        };
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 8,
      maxToolCalls: 2,
      sessionDirectory: directory
    }).run("use the tools");

    assert.equal(result.output, "预算用完后的总结");
    assert.equal(result.steps, 1);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.tools.length, 1);
    assert.equal(requests[1]?.tools.length, 0);
    assert.equal(
      result.session.records.filter((record) => record.type === "tool/result").length,
      2
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop aborts in-flight tools when the time budget expires", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-time-budget-test-"));
  try {
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      name: "time-budget",
      async complete(request) {
        requests.push(request);
        if (request.tools.length === 0) {
          return { content: "时间预算用完后的总结", toolCalls: [] };
        }
        return {
          content: "",
          toolCalls: [
            { id: "slow-call", name: "slow", arguments: {} }
          ]
        };
      }
    };
    let toolAborted = false;
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    const tools = new ToolRegistry().register({
      name: "slow",
      description: "wait until aborted",
      parameters: { type: "object", properties: {} },
      execute(_args, context) {
        toolStarted();
        return new Promise((_resolve, reject) => {
          context.signal.addEventListener(
            "abort",
            () => {
              toolAborted = true;
              reject(new Error("aborted"));
            },
            { once: true }
          );
        });
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      maxToolCalls: 4,
      maxRunMs: 50,
      sessionDirectory: directory
    }).run("use the slow tool");
    await started;

    assert.equal(toolAborted, true);
    assert.equal(result.output, "时间预算用完后的总结");
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.tools.length, 0);
    const toolResults = result.session.records.filter(
      (record) => record.type === "tool/result"
    );
    assert.equal(toolResults.length, 1);
    const record = toolResults[0]!;
    assert.equal(record.type, "tool/result");
    if (record.type === "tool/result") {
      assert.equal(record.result.isError, true);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop lets in-flight model calls finish after the tool budget expires", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-model-budget-test-"));
  try {
    let calls = 0;
    let modelAborted = false;
    const provider: LlmProvider = {
      name: "model-budget",
      async complete(request) {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "facts" } }]
          };
        }
        if (request.tools.length === 0) {
          return { content: "最终总结", toolCalls: [] };
        }
        return new Promise((resolve) => {
          const finish = (): void => {
            if (request.signal.aborted) modelAborted = true;
            resolve({
              content: "",
              toolCalls: [{ id: "call-2", name: "echo", arguments: { text: "late" } }]
            });
          };
          if (request.signal.aborted) finish();
          else {
            request.signal.addEventListener("abort", () => {
              modelAborted = true;
            }, { once: true });
            setTimeout(finish, 120);
          }
        });
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const startedAt = Date.now();
    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      maxRunMs: 50,
      maxTotalMs: 2_000,
      sessionDirectory: directory
    }).run("use echo");
    const elapsed = Date.now() - startedAt;

    assert.equal(modelAborted, false);
    assert.equal(calls, 3);
    assert.equal(result.output, "最终总结");
    assert.ok(elapsed >= 100, `expected the in-flight model call to finish, took ${elapsed} ms`);
    const toolResults = result.session.records.filter(
      (record) => record.type === "tool/result"
    );
    assert.equal(toolResults.length, 2);
    assert.equal(
      toolResults.filter(
        (record) => record.type === "tool/result" && record.result.isError
      ).length,
      1
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop bounds the final summary by the total time budget", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-total-budget-test-"));
  try {
    let calls = 0;
    let summaryAborted = false;
    const provider: LlmProvider = {
      name: "total-budget",
      async complete(request) {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "facts" } }]
          };
        }
        return new Promise((_resolve, reject) => {
          const fail = (): void => {
            if (request.tools.length === 0) summaryAborted = true;
            reject(
              request.signal.reason instanceof Error
                ? request.signal.reason
                : new Error("aborted")
            );
          };
          if (request.signal.aborted) fail();
          else request.signal.addEventListener("abort", fail, { once: true });
        });
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const startedAt = Date.now();
    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 1,
      maxRunMs: 50,
      maxTotalMs: 150,
      sessionDirectory: directory
    }).run("use echo");
    const elapsed = Date.now() - startedAt;

    assert.equal(summaryAborted, true);
    assert.equal(calls, 2);
    assert.match(result.output, /facts/);
    assert.ok(elapsed < 1_000, `expected early termination, took ${elapsed} ms`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop can run without exposing tools", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-no-tools-test-"));
  let exposedTools: number | undefined;
  try {
    const provider: LlmProvider = {
      name: "no-tools",
      async complete(request) {
        exposedTools = request.tools.length;
        return { content: "直接回答", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 3,
      disableTools: true,
      sessionDirectory: directory
    }).run("图片题");

    assert.equal(result.output, "直接回答");
    assert.equal(result.steps, 1);
    assert.equal(exposedTools, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop ignores tool calls and retries when tools are disabled", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-disabled-tool-call-test-"));
  const requests: LlmRequest[] = [];
  try {
    const provider: LlmProvider = {
      name: "disabled-tools",
      async complete(request) {
        requests.push(request);
        if (requests.length === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call-1",
                name: "web_search",
                arguments: { query: "ignored" }
              }
            ]
          };
        }
        assert.equal(request.tools.length, 0);
        assert.ok(request.messages.every((message) => message.role !== "tool"));
        assert.ok(
          request.messages.some(
            (message) =>
              message.role === "user" &&
              message.content.includes("当前没有可用工具")
          )
        );
        return { content: "直接答案", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry().register({
      name: "web_search",
      description: "search",
      parameters: { type: "object", properties: {} },
      execute() {
        throw new Error("should not execute");
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 2,
      disableTools: true,
      sessionDirectory: directory
    }).run("直接回答");

    assert.equal(result.output, "直接答案");
    assert.equal(result.steps, 2);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.tools.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop excludes tool errors from fallback excerpts", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-tool-error-fallback-test-"));
  try {
    let calls = 0;
    const provider: LlmProvider = {
      name: "tool-error-fallback",
      async complete() {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "call-1", name: "ok", arguments: {} },
              { id: "call-2", name: "bad", arguments: {} }
            ]
          };
        }
        throw new Error("summary unavailable");
      }
    };
    const tools = new ToolRegistry()
      .register({
        name: "ok",
        description: "ok",
        parameters: { type: "object", properties: {} },
        execute() {
          return { value: "usable-tool-output" };
        }
      })
      .register({
        name: "bad",
        description: "bad",
        parameters: { type: "object", properties: {} },
        execute() {
          throw new Error("upstream boom");
        }
      });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 2,
      sessionDirectory: directory
    }).run("use tools");

    assert.ok(result.output.includes("usable-tool-output"));
    assert.ok(!result.output.includes("Tool failed"));
    assert.ok(!result.output.includes("upstream boom"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop attaches user images to the user message", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-image-test-"));
  const requests: LlmRequest[] = [];
  try {
    const provider: LlmProvider = {
      name: "images",
      async complete(request) {
        requests.push({ ...request, messages: [...request.messages] });
        return { content: "浅粉色", toolCalls: [] };
      }
    };

    const result = await new AgentLoop({
      provider,
      tools: new ToolRegistry(),
      maxSteps: 1,
      disableTools: true,
      userImages: ["data:image/png;base64,iVBORw0KGgo="],
      sessionDirectory: directory
    }).run("图片是什么颜色？");

    assert.equal(result.output, "浅粉色");
    const userMessage = requests[0]?.messages.at(-1);
    assert.equal(userMessage?.role, "user");
    assert.deepEqual(userMessage?.images, ["data:image/png;base64,iVBORw0KGgo="]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop keeps user images available while using tools", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-image-tools-test-"));
  const requests: LlmRequest[] = [];
  const image = "data:image/png;base64,iVBORw0KGgo=";
  try {
    const provider: LlmProvider = {
      name: "image-tools",
      async complete(request) {
        requests.push(request);
        if (requests.length === 1) {
          assert.equal(request.tools[0]?.name, "echo");
          return {
            content: "",
            toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "hello" } }]
          };
        }
        assert.ok(request.messages.some((message) => message.role === "tool"));
        return { content: "查到了", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 3,
      maxToolCalls: 8,
      userImages: [image],
      sessionDirectory: directory
    }).run("根据这张索引图查找资料");

    assert.equal(result.output, "查到了");
    assert.equal(result.steps, 2);
    for (const request of requests) {
      const userMessage = request.messages.find((message) => message.role === "user");
      assert.deepEqual(userMessage?.images, [image]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persists the session when an agent run fails", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-fail-test-"));
  try {
    const provider: LlmProvider = {
      name: "broken",
      async complete() {
        throw new Error("provider unavailable");
      }
    };

    await assert.rejects(
      () =>
        new AgentLoop({
          provider,
          tools: new ToolRegistry(),
          sessionDirectory: directory
        }).run("fail"),
      /provider unavailable/
    );

    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const records = (await readFile(path.join(directory, files[0]!), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string });
    assert.equal(records[0]?.type, "session/created");
    assert.ok(!records.some((record) => record.type === "turn/end"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("plugins can register tools and observe lifecycle hooks", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-plugin-test-"));
  const events: string[] = [];
  const plugin: AgentPlugin = {
    name: "echo-plugin",
    setup(context) {
      context.tools.register({
        name: "echo",
        description: "echo input",
        parameters: { type: "object", properties: { text: { type: "string" } } },
        execute(args) {
          return { echoed: args.text };
        }
      });
      context.on("before-step", ({ step }) => { events.push(`before-step:${step}`); });
      context.on("after-tool", ({ result }) => { events.push(`after-tool:${result.name}`); });
      context.on("after-turn", ({ steps }) => { events.push(`after-turn:${steps}`); });
    },
    dispose() { events.push("dispose"); }
  };

  try {
    const loop = new AgentLoop({
      provider: new MockProvider(),
      tools: new ToolRegistry(),
      plugins: [plugin],
      maxSteps: 3,
      sessionDirectory: directory
    });
    const result = await loop.run("run plugin echo");
    assert.equal(result.output, "finished");
    assert.deepEqual(events, [
      "before-step:1",
      "after-tool:echo",
      "before-step:2",
      "after-turn:2",
      "dispose"
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("before-step guidance is appended to the system prompt once per turn", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-hint-test-"));
  try {
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      name: "hint",
      async complete(request) {
        requests.push({
          ...request,
          messages: request.messages.map((message) => ({ ...message }))
        });
        if (requests.length === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "call-1", name: "echo", arguments: { text: "hello" } }
            ]
          };
        }
        return { content: "finished", toolCalls: [] };
      }
    };
    const plugin: AgentPlugin = {
      name: "hint-plugin",
      setup(context) {
        context.on("before-step", () => ({
          systemAppend: "历史经验：优先使用 web_search。"
        }));
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      plugins: [plugin],
      maxSteps: 3,
      sessionDirectory: directory
    }).run("run echo");

    assert.equal(result.output, "finished");
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.match(request.messages[0]!.content, /历史经验/);
      assert.equal(
        request.messages[0]!.content.split("历史经验：优先使用 web_search。")
          .length - 1,
        1
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("before-tool advice reaches the tool context without changing arguments", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-advice-test-"));
  const calls: ToolCall[] = [];
  const observedMessages: ChatMessage[][] = [];
  let observedArgs: Record<string, unknown> | undefined;
  let observedAdvice: ToolMemoryAdvice | undefined;
  const plugin: AgentPlugin = {
    name: "advice-plugin",
    setup(context) {
      context.on("before-tool", ({ call, step, messages }) => {
        calls.push(call);
        observedMessages.push([...messages]);
        return {
          memoryAdvice: {
            tool: call.name,
            scope: "echo.test",
            confidence: 0.8,
            reason: `step ${step}`
          }
        };
      });
    }
  };
  const tools = new ToolRegistry().register({
    name: "echo",
    description: "echo input",
    parameters: { type: "object", properties: { text: { type: "string" } } },
    execute(args, context) {
      observedArgs = args;
      observedAdvice = context.memoryAdvice;
      return { echoed: args.text };
    }
  });

  try {
    const result = await new AgentLoop({
      provider: new MockProvider(),
      tools,
      plugins: [plugin],
      maxSteps: 3,
      sessionDirectory: directory
    }).run("run echo");

    assert.equal(result.output, "finished");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.arguments, { text: "hello" });
    assert.deepEqual(observedArgs, { text: "hello" });
    assert.deepEqual(observedAdvice, {
      tool: "echo",
      scope: "echo.test",
      confidence: 0.8,
      reason: "step 1"
    });
    assert.ok(
      observedMessages[0]?.some(
        (message) => message.role === "user" && message.content === "run echo"
      )
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unknown tools are returned as error results instead of crashing", async () => {
  const tools = new ToolRegistry();
  const result = await tools.execute(
    { id: "missing-1", name: "missing", arguments: {} },
    { sessionId: "test", signal: new AbortController().signal }
  );
  assert.equal(result.isError, true);
  assert.match(result.content, /Unknown tool/);
});

test("tool registry honors per-tool result limits", async () => {
  const tools = new ToolRegistry()
    .register({
      name: "large",
      description: "large result",
      parameters: { type: "object", properties: {} },
      maxResultChars: 20_000,
      execute() {
        return "x".repeat(15_000);
      }
    })
    .register({
      name: "default",
      description: "default result",
      parameters: { type: "object", properties: {} },
      execute() {
        return "x".repeat(15_000);
      }
    });

  const context = { sessionId: "test", signal: new AbortController().signal };
  const large = await tools.execute(
    { id: "large-1", name: "large", arguments: {} },
    context
  );
  const limited = await tools.execute(
    { id: "default-1", name: "default", arguments: {} },
    context
  );

  assert.equal(large.content.length, 15_000);
  assert.equal(limited.content.endsWith("\n...[truncated]"), true);
  assert.equal(limited.content.length, 12_000 + "\n...[truncated]".length);
});

test("agent loop executes independent tool calls in parallel", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-parallel-test-"));
  let active = 0;
  let maxActive = 0;
  const tool = (name: string) => ({
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    async execute() {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 50));
      active -= 1;
      return { tool: name };
    }
  });
  const tools = new ToolRegistry().register(tool("slow_a")).register(tool("slow_b"));
  let calls = 0;
  const provider: LlmProvider = {
    name: "parallel",
    async complete() {
      calls += 1;
      if (calls === 1) {
        return {
          content: "",
          toolCalls: [
            { id: "call-a", name: "slow_a", arguments: {} },
            { id: "call-b", name: "slow_b", arguments: {} }
          ]
        };
      }
      return { content: "done", toolCalls: [] };
    }
  };

  try {
    const result = await new AgentLoop({
      provider,
      tools,
      sessionDirectory: directory,
      maxSteps: 3
    }).run("run both tools");

    assert.equal(maxActive, 2);
    assert.deepEqual(
      result.messages.map((message) => message.role),
      ["system", "user", "assistant", "tool", "tool", "assistant"]
    );
    assert.deepEqual(
      result.messages
        .filter((message) => message.role === "tool")
        .map((message) => message.toolCallId),
      ["call-a", "call-b"]
    );
    assert.deepEqual(
      result.session.records
        .filter((record) => record.type === "tool/call")
        .map((record) => (record.type === "tool/call" ? record.call.id : "")),
      ["call-a", "call-b"]
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop sums token usage across model calls", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-usage-test-"));
  try {
    let calls = 0;
    const provider: LlmProvider = {
      name: "usage",
      async complete() {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "usage-call", name: "echo", arguments: { text: "hi" } }],
            usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 }
          };
        }
        return {
          content: "done",
          toolCalls: [],
          usage: { promptTokens: 130, completionTokens: 20, totalTokens: 150 }
        };
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 3,
      sessionDirectory: directory
    }).run("count usage");

    assert.deepEqual(result.usage, {
      promptTokens: 230,
      completionTokens: 30,
      totalTokens: 260,
      calls: 2
    });
    const end = result.session.records.find((record) => record.type === "turn/end");
    assert.ok(end && end.type === "turn/end");
    assert.deepEqual(end.usage, {
      promptTokens: 230,
      completionTokens: 30,
      totalTokens: 260,
      calls: 2
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("session persists core events", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-session-test-"));
  try {
    const session = new SessionLog({ cwd: "/tmp" });
    session.append({ type: "turn/start", turnId: "turn-1", input: "hello" });
    session.append({
      type: "turn/end",
      turnId: "turn-1",
      output: "ok",
      steps: 1
    });
    const file = await session.persist(directory);
    assert.ok(existsSync(file));
    assert.deepEqual(
      session.records.map((record) => record.type),
      ["session/created", "turn/start", "turn/end"]
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop compacts older tool results before sending requests", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-compact-test-"));
  try {
    const requests: ChatMessage[][] = [];
    let calls = 0;
    const provider: LlmProvider = {
      name: "compaction",
      async complete(request) {
        calls += 1;
        requests.push(request.messages.map((message) => ({ ...message })));
        if (calls <= 2) {
          return {
            content: "",
            toolCalls: [
              { id: `call-${calls}`, name: "big", arguments: { n: calls } }
            ]
          };
        }
        return { content: "done", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry().register({
      name: "big",
      description: "return a large result",
      parameters: { type: "object", properties: {} },
      execute(args) {
        return `${"A".repeat(5000)}END-${String(args.n)}`;
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      maxContextChars: 6000,
      sessionDirectory: directory
    }).run("summarize");

    assert.equal(result.output, "done");
    assert.equal(requests.length, 3);
    const last = requests[2]!;
    const total = last.reduce(
      (sum, message) =>
        sum +
        message.content.length +
        (message.toolCalls ? JSON.stringify(message.toolCalls).length : 0),
      0
    );
    assert.ok(total <= 6300, `request should be compacted, got ${total}`);
    const requestTools = last.filter((message) => message.role === "tool");
    assert.equal(requestTools.length, 2);
    assert.ok(requestTools[0]!.content.includes("上下文已压缩"));
    assert.ok(requestTools[0]!.content.includes("END-1"));
    assert.ok(requestTools[1]!.content.includes("END-2"));
    const storedTools = result.messages.filter(
      (message) => message.role === "tool"
    );
    assert.ok(storedTools.every((message) => message.content.length >= 5000));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop falls back to summary after a model timeout", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-timeout-test-"));
  try {
    const requests: LlmRequest[] = [];
    let calls = 0;
    const provider: LlmProvider = {
      name: "timeout",
      async complete(request) {
        requests.push(request);
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "hello" } }]
          };
        }
        if (calls === 2) throw new Error("request timed out after 30000 ms");
        return { content: "基于检索的总结", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      sessionDirectory: directory
    }).run("use the tool");

    assert.equal(result.output, "基于检索的总结");
    assert.equal(requests.length, 3);
    assert.equal(requests[2]?.tools.length, 0);
    assert.ok(
      result.session.records.some(
        (record) =>
          record.type === "assistant/message" &&
          record.message.content === "基于检索的总结"
      )
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop returns collected excerpts when summary also fails", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-timeout-fallback-test-"));
  try {
    const requests: LlmRequest[] = [];
    let calls = 0;
    const provider: LlmProvider = {
      name: "timeout-all",
      async complete(request) {
        requests.push(request);
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "hello" } }]
          };
        }
        throw new Error("request timed out after 30000 ms");
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      sessionDirectory: directory
    }).run("use the tool");

    assert.equal(calls, 4);
    assert.equal(requests[2]?.tools.length, 0);
    assert.equal(requests[3]?.tools.length, 0);
    assert.ok(requests[3]!.messages.every((message) => message.role !== "tool"));
    assert.ok(
      requests[3]!.messages.some((message) => message.content.includes("hello"))
    );
    assert.ok(result.output.includes("hello"));
    assert.ok(
      result.session.records.some((record) => record.type === "turn/end")
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop retries a failed summary with focused tool excerpts", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-summary-retry-test-"));
  try {
    const requests: LlmRequest[] = [];
    let calls = 0;
    const provider: LlmProvider = {
      name: "summary-retry",
      async complete(request) {
        requests.push(request);
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "call-1", name: "big", arguments: {} }]
          };
        }
        if (calls === 2) throw new Error("HTTP 400: context too long");
        if (calls === 3) throw new Error("HTTP 400: context too long");
        return { content: "聚焦上下文后的最终总结", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry().register({
      name: "big",
      description: "return a large result",
      parameters: { type: "object", properties: {} },
      execute() {
        return `${"A".repeat(8_000)}KEY-FACT`;
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      maxContextChars: 60_000,
      sessionDirectory: directory
    }).run("总结事实");

    assert.equal(calls, 4);
    assert.equal(result.output, "聚焦上下文后的最终总结");
    assert.equal(requests[3]?.tools.length, 0);
    const focusedChars = requests[3]!.messages.reduce(
      (sum, message) => sum + message.content.length,
      0
    );
    assert.ok(focusedChars <= 16_000, `focused request too large: ${focusedChars}`);
    assert.ok(
      requests[3]!.messages.some(
        (message) => message.role === "user" && message.content.includes("KEY-FACT")
      )
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop retries when the model returns an empty final answer", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-empty-final-test-"));
  try {
    const requests: LlmRequest[] = [];
    let calls = 0;
    const provider: LlmProvider = {
      name: "empty-final",
      async complete(request) {
        requests.push(request);
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "hello" } }]
          };
        }
        if (calls === 2) return { content: "", toolCalls: [] };
        return { content: "最终总结", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      sessionDirectory: directory
    }).run("use the tool");

    assert.equal(calls, 3);
    assert.equal(requests[2]?.tools.length, 0);
    assert.equal(result.output, "最终总结");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop falls back to tool evidence when the summary is empty", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-empty-summary-test-"));
  try {
    let calls = 0;
    const provider: LlmProvider = {
      name: "empty-summary",
      async complete() {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "hello" } }]
          };
        }
        if (calls === 2) return { content: "", toolCalls: [] };
        return { content: "", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      sessionDirectory: directory
    }).run("use the tool");

    assert.equal(calls, 3);
    assert.ok(result.output.includes("hello"));
    assert.ok(!result.output.includes("未能生成最终总结"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop requires a successful web_fetch after web_search", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-fetch-after-search-test-"));
  try {
    const requests: LlmRequest[] = [];
    let calls = 0;
    const provider: LlmProvider = {
      name: "fetch-after-search",
      async complete(request) {
        requests.push(request);
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "search-1", name: "web_search", arguments: { query: "示例" } }]
          };
        }
        if (calls === 2) return { content: "只基于搜索摘要的答案", toolCalls: [] };
        if (calls === 3) {
          const reminder = request.messages.at(-1);
          assert.equal(reminder?.role, "user");
          assert.ok(reminder?.content.includes("web_fetch"));
          assert.ok(reminder?.content.includes("还没有成功抓取"));
          return {
            content: "",
            toolCalls: [{ id: "fetch-1", name: "web_fetch", arguments: { url: "https://example.com" } }]
          };
        }
        return { content: "核实后的答案", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry()
      .register({
        name: "web_search",
        description: "search",
        parameters: { type: "object", properties: { query: { type: "string" } } },
        execute() {
          return { results: [{ title: "示例", url: "https://example.com" }] };
        }
      })
      .register({
        name: "web_fetch",
        description: "fetch",
        parameters: { type: "object", properties: { url: { type: "string" } } },
        execute() {
          return { content: "原文事实" };
        }
      });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 6,
      requireFetchAfterSearch: true,
      sessionDirectory: directory
    }).run("查找示例");

    assert.equal(calls, 4);
    assert.equal(result.output, "核实后的答案");
    assert.ok(requests.some((request) =>
      request.messages.some(
        (message) => message.role === "user" && message.content.includes("还没有成功抓取")
      )
    ));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop does not repeat the fetch reminder after a failed web_fetch", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-fetch-failure-test-"));
  try {
    let calls = 0;
    const provider: LlmProvider = {
      name: "fetch-failure",
      async complete() {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [{ id: "search-1", name: "web_search", arguments: { query: "示例" } }]
          };
        }
        if (calls === 2) return { content: "摘要答案", toolCalls: [] };
        if (calls === 3) {
          return {
            content: "",
            toolCalls: [{ id: "fetch-1", name: "web_fetch", arguments: { url: "https://example.com" } }]
          };
        }
        return { content: "抓取失败后的答案", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry()
      .register({
        name: "web_search",
        description: "search",
        parameters: { type: "object", properties: { query: { type: "string" } } },
        execute() {
          return { results: [{ title: "示例", url: "https://example.com" }] };
        }
      })
      .register({
        name: "web_fetch",
        description: "fetch",
        parameters: { type: "object", properties: { url: { type: "string" } } },
        execute() {
          throw new Error("blocked");
        }
      });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 6,
      requireFetchAfterSearch: true,
      sessionDirectory: directory
    }).run("查找示例");

    assert.equal(calls, 4);
    assert.equal(result.output, "抓取失败后的答案");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent loop adds checklist guidance to later progress prompts", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-agent-checklist-test-"));
  try {
    const requests: LlmRequest[] = [];
    let calls = 0;
    const provider: LlmProvider = {
      name: "checklist",
      async complete(request) {
        requests.push(request);
        calls += 1;
        if (calls <= 2) {
          return {
            content: "",
            toolCalls: [{ id: `call-${calls}`, name: "echo", arguments: { text: String(calls) } }]
          };
        }
        return { content: "完成", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry().register({
      name: "echo",
      description: "echo input",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute(args) {
        return { echoed: args.text };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      sessionDirectory: directory
    }).run("列出名单");

    assert.equal(result.output, "完成");
    assert.equal(calls, 3);
    const thirdRequestText = requests[2]?.messages.at(-1)?.content ?? "";
    assert.match(thirdRequestText, /对象\/列清单/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
