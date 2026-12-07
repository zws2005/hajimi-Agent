import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  readToolMemorySnapshot,
  type ToolMemoryEntry,
  type ToolMemorySnapshot
} from "../src/core/plugins/tool-experience-memory";
import { formatToolMemorySnapshot } from "../src/app/tui/memory-format";

const TIMESTAMP = "2026-12-01T00:00:00.000Z";
const NOW = new Date("2026-12-07T00:00:00.000Z");

function entry(
  id: string,
  overrides: Partial<ToolMemoryEntry> = {}
): ToolMemoryEntry {
  return {
    id,
    scope: "web_search.general.zh",
    argsFingerprint: `hmac-sha256:${"a".repeat(64)}`,
    contextTags: ["general", "zh"],
    status: "final",
    outcome: {
      success: true,
      durationMs: 1000,
      metrics: { successRate: 0.8, avgDurationMs: 900 }
    },
    lesson: `${id} lesson`,
    lessonSource: "template",
    confidence: 0.7,
    observations: 5,
    createdAt: TIMESTAMP,
    lastUsedAt: TIMESTAMP,
    expiresAt: "2027-03-01T00:00:00.000Z",
    provenance: {
      sessionId: "session-test",
      turnId: "turn-test",
      toolCallId: id
    },
    ...overrides
  };
}

function snapshot(): ToolMemorySnapshot {
  return {
    directory: "/state/memory/tools",
    tools: [
      {
        tool: "web_search",
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
        entries: [
          entry("exp_low", {
            scope: "web_search.news.zh",
            confidence: 0.4,
            lesson: "low confidence lesson",
            expiresAt: "2026-12-05T00:00:00.000Z"
          }),
          entry("exp_high", {
            scope: "web_search.general.en",
            confidence: 0.9,
            lesson: "high confidence lesson"
          })
        ]
      },
      {
        tool: "web_fetch",
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
        entries: [
          entry("exp_fetch", {
            scope: "web_fetch.http.example.com",
            confidence: 0.6,
            lesson: "fetch lesson"
          })
        ]
      }
    ]
  };
}

test("memory snapshot shows tool totals with a read-only hint", () => {
  const lines = formatToolMemorySnapshot(snapshot(), "", { now: NOW });
  assert.match(lines[0] ?? "", /2 个工具 · 3 条/);
  assert.equal(lines[1], "目录: /state/memory/tools");
  assert.ok(lines.some((line) => /web_search\s+2 条/.test(line)));
  assert.ok(lines.some((line) => /web_fetch\s+1 条/.test(line)));
  assert.ok(lines.some((line) => line.includes("/memory <工具名>")));
});

test("memory snapshot filters one tool and marks expired entries", () => {
  const lines = formatToolMemorySnapshot(snapshot(), "web_search", {
    now: NOW
  });
  assert.equal(lines[0], "[记忆] web_search · 2 条");
  const highIndex = lines.findIndex((line) => line.includes("high confidence"));
  const lowIndex = lines.findIndex((line) => line.includes("low confidence"));
  assert.ok(highIndex > 0 && lowIndex > highIndex);
  assert.ok(lines.some((line) => /^● 1\. 0\.90/.test(line)));
  assert.ok(lines.some((line) => /^○ 2\. 0\.40/.test(line)));
  assert.ok(lines.some((line) => line.includes("已过期")));
  assert.ok(lines.some((line) => line.includes("经验: low confidence lesson")));
});

test("memory snapshot handles empty and unknown tools", () => {
  const empty = formatToolMemorySnapshot(
    { directory: "/state/memory/tools", tools: [] },
    "",
    { now: NOW }
  );
  assert.equal(empty[0], "[记忆] 暂无工具经验。");

  const unknown = formatToolMemorySnapshot(snapshot(), "missing_tool", {
    now: NOW
  });
  assert.match(unknown[0] ?? "", /未找到工具/);
  assert.match(unknown[1] ?? "", /web_search, web_fetch/);
});

test("memory snapshot caps detail entries unless --all is set", () => {
  const entries = Array.from({ length: 25 }, (_, index) =>
    entry(`exp_${index}`, { confidence: 0.5 + index / 100 })
  );
  const data: ToolMemorySnapshot = {
    directory: "/state/memory/tools",
    tools: [
      { tool: "web_search", createdAt: TIMESTAMP, updatedAt: TIMESTAMP, entries }
    ]
  };
  const capped = formatToolMemorySnapshot(data, "web_search", { now: NOW });
  assert.ok(capped.some((line) => line.includes("另有 5 条")));
  assert.equal(
    capped.filter((line) => /^● \d+\./.test(line)).length,
    20
  );

  const all = formatToolMemorySnapshot(data, "web_search", {
    now: NOW,
    all: true
  });
  assert.equal(
    all.filter((line) => /^● \d+\./.test(line)).length,
    25
  );
  assert.equal(all.some((line) => line.includes("另有")), false);
});

test("readToolMemorySnapshot loads experience packs without writing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hajimi-tui-memory-"));
  const toolsDirectory = path.join(root, "memory", "tools");
  await mkdir(toolsDirectory, { recursive: true });
  const file = path.join(toolsDirectory, "web_search.dsh");
  await writeFile(
    file,
    `${JSON.stringify(
      {
        kind: "hajimi-agent.tool-memory",
        schemaVersion: 1,
        tool: "web_search",
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
        entries: [entry("exp_readonly")]
      },
      null,
      2
    )}\n`,
    { encoding: "utf8" }
  );
  const before = await readFile(file, "utf8");

  try {
    const view = await readToolMemorySnapshot({
      stateDirectory: root,
      now: () => new Date(NOW)
    });
    assert.equal(view.directory, toolsDirectory);
    assert.equal(view.tools.length, 1);
    assert.equal(view.tools[0]?.tool, "web_search");
    assert.equal(view.tools[0]?.entries.length, 1);
    assert.equal(await readFile(file, "utf8"), before);

    const memoryNames = await readdir(path.join(root, "memory"));
    assert.equal(memoryNames.includes(".salt"), false);
    const toolNames = await readdir(toolsDirectory);
    assert.equal(
      toolNames.some(
        (name) => name.endsWith(".bak") || name.includes(".tmp-")
      ),
      false
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});