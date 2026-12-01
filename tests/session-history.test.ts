import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AppRuntime, formatSessionRecords } from "../src/app/runtime";
import { loadConfig } from "../src/app/config";
import type { SessionRecord } from "../src/core/session/types";

function records(id: string, input: string, output: string, at: string): SessionRecord[] {
  return [
    {
      type: "session/created",
      header: { id, createdAt: at, cwd: "/tmp" },
      at
    },
    { type: "turn/start", turnId: `turn-${id}`, input, at },
    {
      type: "user/message",
      message: { role: "user", content: input },
      at
    },
    {
      type: "assistant/message",
      message: { role: "assistant", content: output },
      at
    },
    {
      type: "turn/end",
      turnId: `turn-${id}`,
      output,
      steps: 1,
      at
    }
  ];
}

async function writeSession(
  directory: string,
  id: string,
  input: string,
  output: string,
  timestamp: string
): Promise<string> {
  const file = path.join(directory, `${id}.jsonl`);
  await writeFile(
    file,
    records(id, input, output, timestamp)
      .map((record) => JSON.stringify(record))
      .join("\n") + "\n",
    "utf8"
  );
  const time = new Date(timestamp);
  await utimes(file, time, time);
  return file;
}

test("lists and loads persisted agent sessions for the TUI history browser", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hajimi-history-test-"));
  try {
    await writeSession(
      directory,
      "older-session",
      "旧任务",
      "旧回答",
      "2026-11-20T08:00:00.000Z"
    );
    const latestPath = await writeSession(
      directory,
      "latest-session",
      "最近任务",
      "最近回答",
      "2026-11-26T08:00:00.000Z"
    );
    const config = {
      ...loadConfig({}),
      sessionDir: directory,
      traceDir: path.join(directory, "traces")
    };
    const runtime = new AppRuntime(config);

    const sessions = await runtime.listSessions();
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0]?.id, "latest-session");
    assert.equal(sessions[0]?.input, "最近任务");
    assert.equal(sessions[0]?.output, "最近回答");

    const latest = await runtime.loadSession("latest");
    assert.equal(latest?.summary.path, latestPath);
    assert.ok(latest?.lines.includes("用户:\n最近任务"));
    assert.ok(latest?.lines.includes("助手:\n最近回答"));

    const byId = await runtime.loadSession("older-session");
    assert.equal(byId?.summary.input, "旧任务");
    assert.equal(await runtime.loadSession("missing"), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("formats tool activity without duplicating the final answer", () => {
  const lines = formatSessionRecords([
    {
      type: "user/message",
      message: { role: "user", content: "抓取测试" },
      at: "2026-11-26T08:00:00.000Z"
    },
    {
      type: "tool/call",
      call: { id: "call-1", name: "crawl_url", arguments: { url: "https://example.com" } },
      at: "2026-11-26T08:00:01.000Z"
    },
    {
      type: "tool/result",
      result: {
        callId: "call-1",
        name: "crawl_url",
        content: "ok",
        isError: false,
        durationMs: 10
      },
      at: "2026-11-26T08:00:02.000Z"
    },
    {
      type: "assistant/message",
      message: { role: "assistant", content: "抓取完成" },
      at: "2026-11-26T08:00:03.000Z"
    },
    {
      type: "turn/end",
      turnId: "turn-1",
      output: "抓取完成",
      steps: 2,
      at: "2026-11-26T08:00:04.000Z"
    }
  ]);
  assert.deepEqual(lines, [
    "用户:\n抓取测试",
    "",
    '● crawl_url {"url":"https://example.com"}',
    "✔ crawl_url 10 ms",
    "助手:\n抓取完成",
    "",
    "本轮完成 · 2 steps",
    ""
  ]);
});
