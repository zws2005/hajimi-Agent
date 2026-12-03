import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ToolRegistry } from "../src/core/agent";
import type { ToolExecutionResult } from "../src/core/agent/types";
import type { ToolCall } from "../src/core/llm/types";
import { PluginRegistry } from "../src/core/plugins/providers/deepseek";
import { createToolExperienceMemoryPlugin } from "../src/core/plugins/tool-experience-memory";
import { SessionLog } from "../src/core/session";

const FIXED_NOW = new Date("2026-12-03T00:00:00.000Z");

function fixedNow(): Date {
  return new Date(FIXED_NOW);
}

function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown>
): ToolCall {
  return { id, name, arguments: args };
}

function toolResult(
  call: ToolCall,
  content: unknown,
  isError = false,
  durationMs = 1200
): ToolExecutionResult {
  return {
    callId: call.id,
    name: call.name,
    content: typeof content === "string" ? content : JSON.stringify(content),
    isError,
    durationMs
  };
}

async function readDocument(
  root: string,
  tool: string
): Promise<Record<string, unknown>> {
  const content = await readFile(
    path.join(root, "memory", "tools", `${tool}.dsh`),
    "utf8"
  );
  return JSON.parse(content) as Record<string, unknown>;
}

test("memory plugin writes final .dsh without raw search query", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hajimi-memory-"));
  const traces: string[] = [];
  const session = new SessionLog({ cwd: "/tmp" });
  const registry = new PluginRegistry(session, new ToolRegistry());
  const query = "NASA 中文新闻";
  const call = toolCall("call-1", "web_search", {
    query,
    topic: "news",
    maxResults: 5
  });
  const result = toolResult(call, {
    query,
    provider: "tavily",
    results: [
      { title: "A", url: "https://example.com/a?token=secret" },
      { title: "B", url: "https://example.com/b" }
    ]
  });

  try {
    await registry.setup([
      createToolExperienceMemoryPlugin({
        stateDirectory: root,
        now: fixedNow,
        onTrace: (type) => traces.push(type)
      })
    ]);

    await registry.emit("after-tool", {
      call,
      result,
      turnId: "turn-1",
      step: 1
    });
    await registry.emit("after-turn", { output: "done", steps: 1 });
    await registry.emit("before-step", {
      step: 1,
      messages: [{ role: "user", content: "请用 web_search 查询 NASA 新闻" }]
    });
    await registry.dispose();

    const document = await readDocument(root, "web_search");
    const entries = document.entries as Array<Record<string, unknown>>;
    assert.equal(entries.length, 1);
    const entry = entries[0]!;
    assert.equal(entry.scope, "web_search.news.zh");
    assert.equal(entry.status, "final");
    assert.equal(entry.observations, 1);
    assert.equal(entry.lessonSource, "template");
    assert.match(String(entry.argsFingerprint), /^hmac-sha256:[a-f0-9]{64}$/);
    const outcome = entry.outcome as Record<string, unknown>;
    const metrics = outcome.metrics as Record<string, unknown>;
    assert.equal(outcome.success, true);
    assert.equal(metrics.resultCount, 2);
    assert.equal(metrics.emptyContent, false);
    assert.match(String(entry.lesson), /^web_search web_search\.news\.zh/);

    const raw = await readFile(
      path.join(root, "memory", "tools", "web_search.dsh"),
      "utf8"
    );
    assert.equal(raw.includes(query), false);
    assert.equal(raw.includes("token=secret"), false);
    assert.equal(raw.includes("example.com/a"), false);

    assert.equal(traces.includes("memory/load"), true);
    assert.equal(traces.includes("memory/update"), true);
    assert.equal(traces.includes("memory/write"), true);
    assert.equal(traces.includes("memory/retrieve"), true);

    const fileStat = await stat(
      path.join(root, "memory", "tools", "web_search.dsh")
    );
    assert.equal(fileStat.mode & 0o777, 0o600);
  } finally {
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("memory plugin extracts web_fetch and crawl_url metrics", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hajimi-memory-"));
  const session = new SessionLog({ cwd: "/tmp" });
  const registry = new PluginRegistry(session, new ToolRegistry());
  const fetchCall = toolCall("call-fetch", "web_fetch", {
    url: "https://example.com/article?token=secret",
    maxChars: 1000
  });
  const fetchResult = toolResult(fetchCall, {
    provider: "native",
    status: 200,
    contentType: "text/html; charset=utf-8",
    contentLength: 123,
    truncated: false,
    content: "hello"
  });
  const crawlCall = toolCall("call-crawl", "crawl_url", {
    url: "https://item.jd.com/123.html",
    pages: 2
  });
  const crawlResult = toolResult(crawlCall, {
    kind: "jd.product",
    sourceName: "jd",
    rowCount: 42
  });

  try {
    await registry.setup([
      createToolExperienceMemoryPlugin({
        stateDirectory: root,
        now: fixedNow
      })
    ]);
    await registry.emit("after-tool", {
      call: fetchCall,
      result: fetchResult,
      turnId: "turn-2",
      step: 1
    });
    await registry.emit("after-tool", {
      call: crawlCall,
      result: crawlResult,
      turnId: "turn-2",
      step: 2
    });
    await registry.emit("after-turn", { output: "done", steps: 2 });
    await registry.dispose();

    const fetchDocument = await readDocument(root, "web_fetch");
    const fetchEntry = (
      fetchDocument.entries as Array<Record<string, unknown>>
    )[0]!;
    const fetchMetrics = (fetchEntry.outcome as Record<string, unknown>)
      .metrics as Record<string, unknown>;
    assert.equal(fetchEntry.scope, "web_fetch.native.example.com");
    assert.equal(fetchMetrics.status, 200);
    assert.equal(fetchMetrics.contentLength, 123);
    assert.equal(fetchMetrics.emptyContent, false);
    assert.deepEqual(fetchEntry.contextTags, ["native", "example.com", "html"]);

    const fetchRaw = await readFile(
      path.join(root, "memory", "tools", "web_fetch.dsh"),
      "utf8"
    );
    assert.equal(fetchRaw.includes("token=secret"), false);
    assert.equal(fetchRaw.includes("example.com/article"), false);

    const crawlDocument = await readDocument(root, "crawl_url");
    const crawlEntry = (
      crawlDocument.entries as Array<Record<string, unknown>>
    )[0]!;
    const crawlMetrics = (crawlEntry.outcome as Record<string, unknown>)
      .metrics as Record<string, unknown>;
    assert.equal(crawlEntry.scope, "crawl_url.jd.product");
    assert.equal(crawlMetrics.rowCount, 42);
    assert.equal(crawlMetrics.pagesRequested, 2);

    const crawlRaw = await readFile(
      path.join(root, "memory", "tools", "crawl_url.dsh"),
      "utf8"
    );
    assert.equal(crawlRaw.includes("item.jd.com/123.html"), false);
  } finally {
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("corrupt .dsh is renamed and does not block setup", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hajimi-memory-"));
  const toolsDirectory = path.join(root, "memory", "tools");
  const traces: string[] = [];
  await mkdir(toolsDirectory, { recursive: true });
  await writeFile(path.join(toolsDirectory, "web_search.dsh"), "{not json", {
    encoding: "utf8"
  });

  const session = new SessionLog({ cwd: "/tmp" });
  const registry = new PluginRegistry(session, new ToolRegistry());

  try {
    await registry.setup([
      createToolExperienceMemoryPlugin({
        stateDirectory: root,
        now: fixedNow,
        onTrace: (type) => traces.push(type)
      })
    ]);
    const names = await readdir(toolsDirectory);
    assert.equal(
      names.some((name) => name.startsWith("web_search.dsh.corrupt-")),
      true
    );
    assert.equal(traces.includes("memory/error"), true);
  } finally {
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy zws-agent .dsh is migrated to the current kind", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hajimi-memory-"));
  const toolsDirectory = path.join(root, "memory", "tools");
  await mkdir(toolsDirectory, { recursive: true });
  await writeFile(
    path.join(toolsDirectory, "web_search.dsh"),
    `${JSON.stringify(
      {
        kind: "zws-agent.tool-memory",
        schemaVersion: 1,
        tool: "web_search",
        createdAt: FIXED_NOW.toISOString(),
        updatedAt: FIXED_NOW.toISOString(),
        entries: []
      },
      null,
      2
    )}\n`,
    { encoding: "utf8" }
  );

  const session = new SessionLog({ cwd: "/tmp" });
  const registry = new PluginRegistry(session, new ToolRegistry());

  try {
    await registry.setup([
      createToolExperienceMemoryPlugin({
        stateDirectory: root,
        now: fixedNow
      })
    ]);
    await registry.dispose();

    const document = await readDocument(root, "web_search");
    assert.equal(document.kind, "hajimi-agent.tool-memory");
    const names = await readdir(toolsDirectory);
    assert.equal(
      names.some((name) => name.includes(".corrupt-")),
      false
    );
  } finally {
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("write failure is traced without failing the agent hook", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hajimi-memory-"));
  const errors: Array<Record<string, unknown> | undefined> = [];
  const session = new SessionLog({ cwd: "/tmp" });
  const registry = new PluginRegistry(session, new ToolRegistry());
  const call = toolCall("call-3", "crawl_url", {
    url: "https://example.com/list"
  });
  const result = toolResult(call, { kind: "generic", rowCount: 3 });
  const toolsDirectory = path.join(root, "memory", "tools");

  try {
    await registry.setup([
      createToolExperienceMemoryPlugin({
        stateDirectory: root,
        now: fixedNow,
        onTrace: (type, data) => {
          if (type === "memory/error") errors.push(data);
        }
      })
    ]);
    await rm(toolsDirectory, { recursive: true, force: true });
    await writeFile(toolsDirectory, "blocked", { encoding: "utf8" });

    await registry.emit("after-tool", {
      call,
      result,
      turnId: "turn-3",
      step: 1
    });
    await assert.doesNotReject(
      registry.emit("after-turn", { output: "done", steps: 1 })
    );
    assert.equal(
      errors.some((data) => data?.phase === "write"),
      true
    );
  } finally {
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("plugin can be set up again after dispose and keeps accumulating", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hajimi-memory-"));
  const plugin = createToolExperienceMemoryPlugin({
    stateDirectory: root,
    now: fixedNow
  });
  const call = toolCall("call-4", "web_search", {
    query: "typescript",
    topic: "general"
  });
  const result = toolResult(call, {
    provider: "tavily",
    results: [{ title: "TS", url: "https://www.typescriptlang.org/" }]
  });

  try {
    for (const sessionId of ["session-1", "session-2"]) {
      const session = new SessionLog({ cwd: "/tmp" });
      const registry = new PluginRegistry(session, new ToolRegistry());
      await registry.setup([plugin]);
      await registry.emit("after-tool", {
        call,
        result,
        turnId: sessionId,
        step: 1
      });
      await registry.emit("after-turn", { output: "done", steps: 1 });
      await registry.dispose();
    }

    const document = await readDocument(root, "web_search");
    const entries = document.entries as Array<Record<string, unknown>>;
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.observations, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
