import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentLoop } from "../src/core/agent-loop";
import { condenseToolResult } from "../src/core/agent-loop/evidence";
import { ToolRegistry } from "../src/core/agent";
import type { LlmProvider } from "../src/core/llm";
import {
  canonicalizeUrl,
  classifyPageQuality,
  classifySearchResultQuality,
  classifySourceTier,
  contentFingerprint
} from "../src/core/source-quality";

function toolResult(name: string, payload: unknown) {
  return {
    callId: "call-1",
    name,
    content: JSON.stringify(payload),
    isError: false,
    durationMs: 1
  };
}

test("classifies login, captcha, empty, navigation, error and normal pages", () => {
  assert.equal(classifyPageQuality({ title: "用户登录", content: "请先登录后查看完整内容" }).kind, "login");
  assert.equal(classifyPageQuality({ title: "Article", content: "请先登录后查看完整内容" }).kind, "login");
  assert.equal(
    classifyPageQuality({ title: "安全验证", content: "请完成安全验证后继续访问" }).kind,
    "captcha"
  );
  assert.equal(
    classifyPageQuality({ title: "Just a moment...", content: "Checking your browser before accessing" }).kind,
    "captcha"
  );
  assert.equal(classifyPageQuality({ title: "Empty", content: "" }).kind, "empty");
  assert.equal(classifyPageQuality({ title: "Tiny", content: "hello" }).kind, "empty");
  assert.equal(
    classifyPageQuality({
      title: "",
      content: "## 工作表：Sheet1\n\n| 编号 | 名称 |\n| --- | --- |\n| 1 | 甲 |"
    }).kind,
    "ok"
  );
  assert.equal(
    classifyPageQuality({
      title: "目录",
      content: [
        "[首页](https://example.com/)",
        "[新闻](https://example.com/news)",
        "[体育](https://example.com/sports)",
        "[财经](https://example.com/finance)",
        "[关于我们](https://example.com/about)"
      ].join("\n")
    }).kind,
    "navigation"
  );
  assert.equal(
    classifyPageQuality({
      title: "Report",
      content:
        "The official annual report states that total output increased by twelve percent compared with the previous year. Analysts reviewed the full dataset and confirmed every figure in the published table."
    }).kind,
    "ok"
  );
  assert.equal(classifyPageQuality({ status: 403, title: "Blocked", content: "" }).kind, "captcha");
  assert.equal(classifyPageQuality({ status: 500, title: "Error", content: "" }).kind, "error");
});

test("classifies search snippets that point to login or captcha pages", () => {
  assert.equal(
    classifySearchResultQuality({
      title: "登录",
      url: "https://example.com/login",
      snippet: "请先登录后查看"
    }).kind,
    "login"
  );
  assert.equal(
    classifySearchResultQuality({
      title: "Verify you are human",
      url: "https://example.com/verify",
      snippet: "Please complete the captcha"
    }).kind,
    "captcha"
  );
  assert.equal(
    classifySearchResultQuality({
      title: "Official report",
      url: "https://www.gov.cn/report",
      snippet: "The report was released on Monday."
    }).kind,
    "ok"
  );
});

test("assigns source tiers and prefers official hosts", () => {
  assert.equal(classifySourceTier("https://www.gov.cn/policy/1"), "official");
  assert.equal(classifySourceTier("https://www.tsinghua.edu.cn/news"), "official");
  assert.equal(classifySourceTier("https://www.ox.ac.uk/research"), "official");
  assert.equal(classifySourceTier("https://people.com.cn/n1/2024.html"), "secondary");
  assert.equal(classifySourceTier("https://www.zhihu.com/question/1"), "ugc");
  assert.equal(classifySourceTier("https://www.example.org/report"), "primary");
  assert.equal(classifySourceTier("not a url"), "unknown");
});

test("canonicalizes URLs and fingerprints equivalent content", () => {
  assert.equal(
    canonicalizeUrl("HTTPS://Example.com/a/?utm_source=x&b=2&a=1#section"),
    "https://example.com/a?a=1&b=2"
  );
  assert.equal(canonicalizeUrl("https://example.com/a/"), "https://example.com/a");
  assert.equal(
    contentFingerprint("Hello “World”\n  from   Example"),
    contentFingerprint("hello world from example")
  );
  assert.equal(contentFingerprint("   "), "");
});

test("search evidence filters restricted results and prioritizes official sources", () => {
  const result = toolResult("web_search", {
    query: "policy effective date",
    provider: "test",
    results: [
      {
        title: "Forum answer",
        url: "https://www.zhihu.com/question/1",
        snippet: "The policy takes effect in 2025."
      },
      {
        title: "用户登录",
        url: "https://example.com/login",
        snippet: "请先登录后查看完整内容"
      },
      {
        title: "Official notice",
        url: "https://www.gov.cn/policy/notice",
        snippet: "The policy takes effect in 2025."
      }
    ]
  });
  const condensed = condenseToolResult(result, { task: "When does the policy take effect?" });
  const parsed = JSON.parse(condensed.content) as {
    results: Array<Record<string, unknown>>;
    filteredLowQualityResults?: number;
    warning?: string;
  };
  assert.equal(parsed.results.length, 2);
  assert.equal(parsed.filteredLowQualityResults, 1);
  assert.equal(parsed.results[0]?.sourceTier, "official");
  assert.equal(parsed.results[0]?.title, "Official notice");
  assert.equal(parsed.results[1]?.sourceTier, "ugc");
  assert.match(parsed.warning ?? "", /官方或一手来源/);
});

test("search evidence keeps annotated restricted results when nothing else is usable", () => {
  const result = toolResult("web_search", {
    query: "hidden report",
    provider: "test",
    results: [
      {
        title: "安全验证",
        url: "https://example.com/verify",
        snippet: "请完成安全验证"
      }
    ]
  });
  const condensed = condenseToolResult(result, { task: "hidden report" });
  const parsed = JSON.parse(condensed.content) as {
    results: Array<Record<string, unknown>>;
    lowQualityResults?: number;
    warning?: string;
  };
  assert.equal(parsed.results.length, 1);
  assert.equal(parsed.results[0]?.sourceQuality, "captcha");
  assert.equal(parsed.lowQualityResults, 1);
  assert.match(parsed.warning ?? "", /更换查询词|其他来源/);
});

test("fetch evidence annotates restricted pages and deduplicates identical content", () => {
  const loginResult = toolResult("web_fetch", {
    title: "用户登录",
    url: "https://example.com/login",
    content: "请先登录后查看完整内容"
  });
  const loginCondensed = condenseToolResult(loginResult, { task: "read article" });
  const loginParsed = JSON.parse(loginCondensed.content) as Record<string, unknown>;
  assert.equal(loginParsed.sourceQuality, "login");
  assert.match(String(loginParsed.warning), /更换查询词|其他来源/);

  const fingerprints = new Map<string, string>();
  const articleText =
    "The official filing states that quarterly revenue increased by twelve percent and every division contributed to the result.";
  const first = toolResult("web_fetch", {
    title: "Filing",
    url: "https://www.gov.cn/filing/1",
    content: articleText
  });
  const firstParsed = JSON.parse(
    condenseToolResult(first, { task: "quarterly revenue", seenContentFingerprints: fingerprints }).content
  ) as Record<string, unknown>;
  assert.equal(firstParsed.sourceTier, "official");
  assert.equal(firstParsed.duplicateContent, undefined);
  const second = toolResult("web_fetch", {
    title: "Mirror",
    finalUrl: "https://mirror.example.org/filing",
    content: `  ${articleText}  `
  });
  const secondParsed = JSON.parse(
    condenseToolResult(second, { task: "quarterly revenue", seenContentFingerprints: fingerprints }).content
  ) as Record<string, unknown>;
  assert.equal(secondParsed.duplicateContent, true);
  assert.equal(secondParsed.duplicateOf, "https://www.gov.cn/filing/1");
  assert.match(String(secondParsed.content), /重复/);
});

test("agent loop skips repeated fetches of the same canonical URL within a run", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "dsh-source-quality-test-"));
  try {
    let executeCount = 0;
    const tools = new ToolRegistry().register({
      name: "web_fetch",
      description: "fetch",
      parameters: { type: "object", properties: { url: { type: "string" } } },
      async execute(args) {
        executeCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return {
          title: "Filing",
          url: String(args.url),
          content:
            "The official filing states that quarterly revenue increased by twelve percent during the period."
        };
      }
    });
    let calls = 0;
    let toolMessages: string[] = [];
    const provider: LlmProvider = {
      name: "duplicate-url",
      async complete(request) {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call-1",
                name: "web_fetch",
                arguments: { url: "https://www.example.org/page?utm_source=feed" }
              }
            ]
          };
        }
        if (calls === 2) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call-2",
                name: "web_fetch",
                arguments: { url: "https://www.example.org/page#section" }
              }
            ]
          };
        }
        toolMessages = request.messages
          .filter((message) => message.role === "tool")
          .map((message) => message.content);
        return { content: "done", toolCalls: [] };
      }
    };

    const result = await new AgentLoop({
      provider,
      tools,
      maxSteps: 4,
      sessionDirectory: directory
    }).run("summarize the filing");

    assert.equal(result.output, "done");
    assert.equal(executeCount, 1);
    assert.equal(toolMessages.length, 2);
    assert.doesNotMatch(toolMessages[0] ?? "", /duplicateUrl/);
    const duplicate = JSON.parse(toolMessages[1] ?? "{}") as Record<string, unknown>;
    assert.equal(duplicate.duplicateUrl, true);
    assert.equal(duplicate.url, "https://www.example.org/page");
    assert.match(String(duplicate.message), /未重复请求/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
