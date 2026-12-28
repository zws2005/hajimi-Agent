import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildHarnessSubmission,
  buildHarnessTrace,
  collectHarnessOutputs,
  serializeHarnessTrace,
  truncateUtf8,
  type HarnessTraceRecord
} from "../src/bench/protocol";
import type { SessionEventPayload, SessionRecord } from "../src/core/session/types";

function record(at: string, event: SessionEventPayload): SessionRecord {
  return { ...event, at } as SessionRecord;
}

function parseTrace(text: string): Array<Record<string, unknown>> {
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("truncateUtf8 keeps whole characters within the byte limit", () => {
  assert.equal(truncateUtf8("abcdef", 3), "abc");
  assert.equal(truncateUtf8("abcdef", 0), "");
  assert.equal(truncateUtf8("哈吉米", 4), "哈");
  assert.equal(truncateUtf8("哈吉米", 9), "哈吉米");
  assert.equal(truncateUtf8("a😀", 3), "a");
  assert.equal(truncateUtf8("😀", 3), "");
  assert.ok(!truncateUtf8("哈吉米", 4).includes("�"));
});

test("buildHarnessTrace follows the harness role and field schema", () => {
  const at = "2026-12-10T02:00:00.000Z";
  const later = "2026-12-10T02:00:01.000Z";
  const events: SessionRecord[] = [
    record(at, {
      type: "session/created",
      header: { id: "s1", createdAt: at, cwd: "/tmp/work" }
    }),
    record(at, {
      type: "turn/start",
      turnId: "t1",
      input: "查一下今天的新闻"
    }),
    record(at, {
      type: "user/message",
      message: { role: "user", content: "查一下今天的新闻" }
    }),
    record(later, {
      type: "assistant/message",
      message: {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "c1",
            name: "web_fetch",
            arguments: { url: "https://example.com" }
          }
        ]
      }
    }),
    record(later, {
      type: "tool/call",
      call: {
        id: "c1",
        name: "web_fetch",
        arguments: { url: "https://example.com" }
      }
    }),
    record(later, {
      type: "tool/result",
      result: {
        callId: "c1",
        name: "web_fetch",
        content: "页面正文",
        isError: false,
        durationMs: 12
      }
    }),
    record(later, {
      type: "assistant/message",
      message: { role: "assistant", content: "最终答案" }
    }),
    record(later, {
      type: "turn/end",
      turnId: "t1",
      output: "最终答案",
      steps: 2
    })
  ];

  const records = buildHarnessTrace({
    systemPrompt: "系统提示",
    userPrompt: "查一下今天的新闻",
    events,
    startedAt: Date.parse(at)
  });
  assert.deepEqual(
    records.map((entry) => entry.role),
    ["system", "user", "assistant", "tool", "assistant"]
  );

  const lines = parseTrace(serializeHarnessTrace(records));
  assert.equal(lines.length, 5);
  const allowed: Record<string, string[]> = {
    system: ["seq", "turn", "time", "role", "content"],
    user: ["seq", "turn", "time", "role", "content"],
    assistant: ["seq", "turn", "time", "role", "content"],
    context: ["seq", "turn", "time", "role", "content", "source"],
    tool: ["seq", "turn", "time", "end_time", "role", "name", "arguments", "result"]
  };
  lines.forEach((line, index) => {
    assert.equal(line.seq, index);
    const role = line.role as string;
    assert.ok(role in allowed);
    assert.deepEqual(Object.keys(line).sort(), allowed[role]!.sort());
    assert.ok(typeof line.time === "number" && line.time >= 0);
    assert.ok(typeof line.turn === "number" && line.turn >= 0);
    if (role === "system") {
      assert.equal(line.turn, 0);
    } else {
      assert.equal(line.turn, 1);
    }
    if (role === "tool") {
      assert.ok(typeof line.name === "string" && line.name.length > 0);
      assert.equal(typeof line.arguments, "object");
      assert.ok(typeof line.result === "string" && line.result.length > 0);
      assert.ok(
        typeof line.end_time === "number" && line.end_time >= (line.time as number)
      );
    } else {
      assert.ok(typeof line.content === "string");
      if (role !== "assistant") {
        assert.ok(line.content.length > 0);
      }
    }
  });

  const assistantMessages = lines.filter((line) => line.role === "assistant");
  assert.equal(assistantMessages[0]?.content, "");
  assert.equal(assistantMessages[1]?.content, "最终答案");
  const tool = lines.find((line) => line.role === "tool")!;
  assert.deepEqual(tool.arguments, { url: "https://example.com" });
  assert.equal(tool.result, "页面正文");
});

test("serializeHarnessTrace keeps oversized traces under the 4 MiB limit", () => {
  const records: HarnessTraceRecord[] = [];
  for (let index = 0; index < 60; index += 1) {
    records.push({
      role: "tool",
      turn: index + 1,
      time: 1_700_000_000_000 + index,
      end_time: 1_700_000_000_010 + index,
      name: "web_fetch",
      arguments: { url: `https://example.com/${index}` },
      result: "结".repeat(200_000)
    });
  }
  const text = serializeHarnessTrace(records);
  assert.ok(Buffer.byteLength(text, "utf8") <= 3_500_000);
  const lines = parseTrace(text);
  assert.ok(lines.length >= 2);
  lines.forEach((line, index) => {
    assert.equal(line.seq, index);
    assert.equal(line.role, "tool");
    assert.equal((line.arguments as { url?: string }).url !== undefined, true);
  });
});

test("buildHarnessSubmission emits one strict hb_result object", () => {
  const line = buildHarnessSubmission({
    answer: "结论\n<hb_result>not a marker</hb_result>",
    trace: "/tmp/work/.hajimi-trace.jsonl",
    outputs: [{ path: "data/pages/a.csv", content: "文件说明" }]
  });
  assert.ok(line.startsWith("<hb_result>"));
  assert.ok(line.endsWith("</hb_result>"));
  const body = line.slice(
    "<hb_result>".length,
    line.length - "</hb_result>".length
  );
  const submission = JSON.parse(body) as {
    answer: string;
    trace: string;
    outputs: Array<{ path: string; content: string }>;
  };
  assert.deepEqual(Object.keys(submission).sort(), ["answer", "outputs", "trace"]);
  assert.ok(!submission.answer.includes("<hb_result>"));
  assert.ok(!submission.answer.includes("</hb_result>"));
  assert.equal(submission.trace, "/tmp/work/.hajimi-trace.jsonl");
  assert.deepEqual(submission.outputs, [
    { path: "data/pages/a.csv", content: "文件说明" }
  ]);

  const long = buildHarnessSubmission({
    answer: "答".repeat(400_000),
    trace: "/tmp/t.jsonl",
    outputs: []
  });
  const parsed = JSON.parse(
    long.slice("<hb_result>".length, long.length - "</hb_result>".length)
  ) as { answer: string };
  assert.ok(Buffer.byteLength(parsed.answer, "utf8") <= 900_000);
  assert.ok(parsed.answer.length > 0);
});

test("collectHarnessOutputs lists any regular file under cwd", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hajimi-bench-out-"));
  try {
    await mkdir(path.join(directory, "data", "pages"), { recursive: true });
    await mkdir(path.join(directory, "node_modules"), { recursive: true });
    await writeFile(path.join(directory, "data", "pages", "a.csv"), "a,b\n1,2\n");
    await writeFile(path.join(directory, "notes.md"), "# 说明\n");
    await writeFile(path.join(directory, "report.pdf"), "%PDF-1.4\n");
    await writeFile(path.join(directory, ".hidden.json"), "{}");
    await writeFile(path.join(directory, "node_modules", "x.json"), "{}");
    await writeFile(path.join(directory, "big.csv"), "x".repeat(5 * 1024 * 1024));

    const outputs = await collectHarnessOutputs(directory);
    assert.deepEqual(
      outputs.map((output) => output.path),
      ["big.csv", "data/pages/a.csv", "notes.md", "report.pdf"]
    );
    for (const output of outputs) {
      assert.ok(output.content.trim().length > 0);
      assert.ok(!output.path.includes("\\"));
      assert.ok(!output.path.startsWith("/"));
      assert.ok(!output.path.includes(".."));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("buildHarnessTrace omits signed attachment links", () => {
  const signedImage = "https://example.org/invoice.png?sig=secret";
  const signedFile = "https://example.org/items.csv?sig=secret2";
  const prompt = [
    "核对发票金额和清单是否一致。",
    `![附件 1](${signedImage})`,
    `[附件 2](${signedFile})`
  ].join("\n");
  const records = buildHarnessTrace({
    systemPrompt: "系统提示",
    userPrompt: prompt,
    events: [
      record("2026-12-10T02:00:00.000Z", {
        type: "assistant/message",
        message: {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "c1", name: "web_fetch", arguments: { url: signedImage } }
          ]
        }
      }),
      record("2026-12-10T02:00:01.000Z", {
        type: "tool/result",
        result: {
          callId: "c1",
          name: "web_fetch",
          content: `已读取 ${signedFile}`,
          isError: false,
          durationMs: 3
        }
      })
    ],
    startedAt: Date.parse("2026-12-10T02:00:00.000Z")
  });
  const text = serializeHarnessTrace(records);
  assert.ok(text.includes("附件 1"));
  assert.ok(text.includes("附件 2"));
  assert.ok(!text.includes("example.org"));
  assert.ok(!text.includes("sig="));
  const tool = parseTrace(text).find((line) => line.role === "tool")!;
  assert.deepEqual(tool.arguments, { url: "附件 1" });
});

test("buildHarnessTrace redacts secrets from content and tool data", () => {
  const secret = "sk-test-SECRET-123456";
  const records = buildHarnessTrace({
    systemPrompt: "系统提示",
    userPrompt: `调用模型时使用 ${secret} 作为密钥。`,
    events: [
      record("2026-12-10T02:00:00.000Z", {
        type: "assistant/message",
        message: {
          role: "assistant",
          content: `密钥是 ${secret}`,
          toolCalls: [
            {
              id: "c1",
              name: "web_fetch",
              arguments: { url: "https://example.org", key: secret }
            }
          ]
        }
      }),
      record("2026-12-10T02:00:01.000Z", {
        type: "tool/result",
        result: {
          callId: "c1",
          name: "web_fetch",
          content: `请求头包含 ${secret}`,
          isError: false,
          durationMs: 3
        }
      })
    ],
    startedAt: Date.parse("2026-12-10T02:00:00.000Z"),
    secrets: [secret]
  });
  const text = serializeHarnessTrace(records);
  assert.ok(!text.includes(secret));
  const lines = parseTrace(text);
  const user = lines.find((line) => line.role === "user")!;
  assert.ok(String(user.content).includes("[redacted]"));
  const tool = lines.find((line) => line.role === "tool")!;
  assert.deepEqual(tool.arguments, {
    url: "https://example.org",
    key: "[redacted]"
  });
  assert.ok(String(tool.result).includes("[redacted]"));
});
