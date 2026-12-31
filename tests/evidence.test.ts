import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentLoop } from "../src/core/agent-loop";
import { condenseToolResult } from "../src/core/agent-loop/evidence";
import { ToolRegistry } from "../src/core/agent";
import type { LlmProvider } from "../src/core/llm";

function toolResult(name: string, payload: unknown) {
  return {
    callId: "call-1",
    name,
    content: JSON.stringify(payload),
    isError: false,
    durationMs: 1
  };
}

test("search evidence drops duplicate URLs and keeps relevant snippet sentences", () => {
  const filler = "Unrelated filler sentence about weather and traffic. ".repeat(12);
  const result = toolResult("web_search", {
    query: "Concorde G-BOAD record flight wreath logo",
    provider: "test",
    results: [
      {
        title: "Concorde record",
        url: "https://Example.com/news/concorde/?utm_source=feed#top",
        snippet: `${filler}The Concorde G-BOAD record flight departed in July 2000. ${filler}`,
        publishedDate: "2000-07-25",
        siteName: "Example"
      },
      {
        title: "Duplicate",
        url: "https://example.com/news/concorde",
        snippet: "duplicate result",
        publishedDate: "2000-07-25"
      },
      {
        title: "State symbol",
        url: "https://example.com/state-symbol",
        snippet: "The state logo contains four wreaths around a shield.",
        publishedDate: "2024-01-02"
      }
    ]
  });
  const condensed = condenseToolResult(result, {
    task: "How many wreaths are in the logo of the state where Port A is located?",
    call: {
      id: "call-1",
      name: "web_search",
      arguments: { query: "Concorde G-BOAD record flight wreath logo" }
    }
  });
  const parsed = JSON.parse(condensed.content) as {
    results: Array<Record<string, unknown>>;
    deduplicatedResults?: number;
  };
  assert.equal(parsed.results.length, 2);
  assert.equal(parsed.deduplicatedResults, 1);
  assert.equal(parsed.results[0]?.publishedDate, "2000-07-25");
  assert.match(String(parsed.results[0]?.snippet), /G-BOAD record flight/);
  assert.doesNotMatch(String(parsed.results[0]?.snippet), /weather and traffic/);
  assert.equal(parsed.results[1]?.title, "State symbol");
});

test("search evidence removes duplicates across crossCheck results", () => {
  const result = toolResult("web_search", {
    query: "test",
    provider: "a",
    results: [{ title: "One", url: "https://example.com/a", snippet: "first" }],
    crossCheck: {
      provider: "b",
      reason: "requested",
      results: [
        { title: "One", url: "https://example.com/a/", snippet: "same" },
        { title: "Two", url: "https://example.com/b", snippet: "second" }
      ]
    }
  });
  const condensed = condenseToolResult(result, { task: "test" });
  const parsed = JSON.parse(condensed.content) as {
    results: unknown[];
    crossCheck: { results: Array<{ title: string }> };
    deduplicatedResults?: number;
  };
  assert.equal(parsed.results.length, 1);
  assert.deepEqual(
    parsed.crossCheck.results.map((item) => item.title),
    ["Two"]
  );
  assert.equal(parsed.deduplicatedResults, 1);
});

test("fetch evidence extracts relevant paragraphs and keeps metadata", () => {
  const relevant =
    "The administrative region logo contains four wreaths around the shield and the Concorde record is noted on the building.";
  const repeated = `${relevant} ${relevant}`;
  const filler = Array.from(
    { length: 24 },
    (_, index) => `Filler paragraph ${index}: ${"lorem ipsum dolor sit amet ".repeat(12)}`
  ).join("\n\n");
  const content = `${filler}\n\n${repeated}\n\n${repeated}\n\nMore unrelated footer text.`;
  const result = toolResult("web_fetch", {
    title: "Logo and Concorde",
    url: "https://example.com/page",
    publishedAt: "2001-11-01",
    content,
    images: [{ alt: "logo", url: "https://example.com/logo.png" }],
    truncated: false
  });
  const condensed = condenseToolResult(result, {
    task: "How many wreaths are in the logo? Which Concorde record is mentioned?"
  });
  const parsed = JSON.parse(condensed.content) as {
    title: string;
    url: string;
    publishedAt: string;
    content: string;
    excerpted?: boolean;
    originalContentChars?: number;
    deduplicatedBlocks?: number;
    images: unknown[];
  };
  assert.equal(parsed.title, "Logo and Concorde");
  assert.equal(parsed.url, "https://example.com/page");
  assert.equal(parsed.publishedAt, "2001-11-01");
  assert.equal(parsed.images.length, 1);
  assert.equal(parsed.excerpted, true);
  assert.equal(parsed.originalContentChars, content.length);
  assert.match(parsed.content, /four wreaths/);
  assert.match(parsed.content, /已按题目相关性节选/);
  assert.ok(parsed.content.length <= 8_000, `content too long: ${parsed.content.length}`);
  assert.ok((parsed.deduplicatedBlocks ?? 0) >= 1);
});

test("fetch evidence deduplicates repeated paragraphs within budget", () => {
  const result = toolResult("web_fetch", {
    title: "Small page",
    url: "https://example.com/small",
    content: "First paragraph.\n\nRepeated paragraph.\n\nRepeated paragraph."
  });
  const condensed = condenseToolResult(result, { task: "read page" });
  const parsed = JSON.parse(condensed.content) as {
    content: string;
    deduplicatedBlocks?: number;
  };
  assert.equal(
    parsed.content.split("Repeated paragraph.").length - 1,
    1
  );
  assert.match(parsed.content, /First paragraph\./);
  assert.equal(parsed.deduplicatedBlocks, 1);
});

test("fetch evidence keeps long markdown tables intact instead of filtering rows", () => {
  const rows = Array.from(
    { length: 120 },
    (_, index) =>
      `| 第${index + 1}号博物馆 | 北京市示例路${index + 1}号 | 免费 |`
  );
  const table = [
    "| 博物馆名称 | 地址 | 开放时间 |",
    "| --- | --- | --- |",
    ...rows
  ].join("\n");
  const filler = Array.from(
    { length: 30 },
    (_, index) => `Unrelated sidebar paragraph ${index}: ${"filler ".repeat(20)}`
  ).join("\n\n");
  const result = toolResult("web_fetch", {
    title: "北京免费博物馆名单",
    url: "https://example.com/museums",
    content: `${table}\n\n${filler}`,
    images: [],
    truncated: false
  });
  const condensed = condenseToolResult(result, {
    task: "列出北京免费博物馆名单"
  });
  const parsed = JSON.parse(condensed.content) as {
    content: string;
    excerpted?: boolean;
  };
  assert.equal(parsed.excerpted, true);
  assert.ok(parsed.content.length <= 8_000);
  assert.match(parsed.content, /\| 博物馆名称 \| 地址 \| 开放时间 \|/);
  assert.match(parsed.content, /\| --- \| --- \| --- \|/);
  assert.match(parsed.content, /\| 第1号博物馆 \| 北京市示例路1号 \| 免费 \|/);
  assert.match(parsed.content, /\| 第120号博物馆 \| 北京市示例路120号 \| 免费 \|/);
});

test("fetch evidence keeps long markdown tables complete beyond the normal budget", () => {
  const rows = Array.from(
    { length: 280 },
    (_, index) =>
      `| 第${index + 1}号单位 | 北京市示例路${index + 1}号 | 2025-01-01 |`
  );
  const table = [
    "| 单位名称 | 地址 | 日期 |",
    "| --- | --- | --- |",
    ...rows
  ].join("\n");
  assert.ok(table.length > 8_000);
  const result = toolResult("web_fetch", {
    title: "完整名单",
    url: "https://example.com/list",
    content: `${table}\n\n${Array.from(
      { length: 20 },
      (_, index) => `Unrelated footer paragraph ${index}: ${"filler ".repeat(20)}`
    ).join("\n\n")}`,
    images: [],
    truncated: false
  });
  const condensed = condenseToolResult(result, {
    task: "列出完整名单"
  });
  const parsed = JSON.parse(condensed.content) as {
    content: string;
    excerpted?: boolean;
  };
  assert.equal(parsed.excerpted, true);
  assert.ok(parsed.content.length <= 16_000);
  assert.match(parsed.content, /\| 第1号单位 \|/);
  assert.match(parsed.content, /\| 第280号单位 \|/);
  assert.doesNotMatch(parsed.content, /表格行过多/);
});

test("oversized markdown tables keep first and last complete rows", () => {
  const rows = Array.from(
    { length: 700 },
    (_, index) =>
      `| 第${index + 1}号单位 | 北京市示例路${index + 1}号 | 2025-01-01 |`
  );
  const table = [
    "| 单位名称 | 地址 | 日期 |",
    "| --- | --- | --- |",
    ...rows
  ].join("\n");
  const result = toolResult("web_fetch", {
    title: "超长名单",
    url: "https://example.com/long-list",
    content: table,
    images: [],
    truncated: false
  });
  const condensed = condenseToolResult(result, {
    task: "列出完整名单"
  });
  const parsed = JSON.parse(condensed.content) as { content: string };
  assert.ok(parsed.content.length <= 16_000);
  assert.match(parsed.content, /\| 单位名称 \| 地址 \| 日期 \|/);
  assert.match(parsed.content, /\| 第1号单位 \|/);
  assert.match(parsed.content, /\| 第700号单位 \|/);
  assert.match(parsed.content, /保留首尾完整行/);
});

test("non-search and non-fetch tool results are left unchanged", () => {
  const plainResult = {
    callId: "call-1",
    name: "echo",
    content: "plain text result",
    isError: false,
    durationMs: 1
  };
  assert.equal(
    condenseToolResult(plainResult, { task: "anything" }).content,
    plainResult.content
  );
  const jsonResult = toolResult("echo", { echoed: "hello" });
  assert.equal(
    condenseToolResult(jsonResult, { task: "anything" }).content,
    jsonResult.content
  );
});

test("agent loop passes condensed evidence to the model", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-evidence-test-"));
  try {
    let calls = 0;
    let toolMessage = "";
    const provider: LlmProvider = {
      name: "evidence",
      async complete(request) {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call-1",
                name: "web_search",
                arguments: { query: "wreath logo" }
              }
            ]
          };
        }
        toolMessage =
          request.messages.find((message) => message.role === "tool")?.content ?? "";
        return { content: "done", toolCalls: [] };
      }
    };
    const tools = new ToolRegistry().register({
      name: "web_search",
      description: "search",
      parameters: { type: "object", properties: { query: { type: "string" } } },
      execute() {
        return {
          query: "wreath logo",
          provider: "test",
          results: [
            {
              title: "Logo",
              url: "https://example.com/logo?utm_source=x",
              snippet: "The logo contains four wreaths.",
              publishedDate: "2024-01-01"
            },
            {
              title: "Logo again",
              url: "https://example.com/logo",
              snippet: "The logo contains four wreaths.",
              publishedDate: "2024-01-01"
            }
          ]
        };
      }
    });

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 3,
      sessionDirectory: directory
    }).run("How many wreaths are in the logo?");

    assert.equal(result.output, "done");
    const parsed = JSON.parse(toolMessage) as {
      results: Array<Record<string, unknown>>;
      deduplicatedResults?: number;
    };
    assert.equal(parsed.results.length, 1);
    assert.equal(parsed.results[0]?.publishedDate, "2024-01-01");
    assert.equal(parsed.deduplicatedResults, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
