#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { loadEnvFile } from "../app/env";
import {
  buildHarnessSubmission,
  buildHarnessTrace,
  collectHarnessOutputs,
  serializeHarnessTrace
} from "../bench/protocol";
import { ToolRegistry } from "../core/agent";
import { AgentLoop } from "../core/agent-loop";
import { OpenAiCompatibleProvider } from "../core/llm";
import { createWebFetchPlugin } from "../core/web-fetch";
import { createWebSearchPlugin } from "../core/websearch";
import type { SessionRecord } from "../core/session/types";

const DEFAULT_MODEL = "deepseek-chat";
const DEFAULT_MAX_STEPS = 10;

const BENCH_SEARCH_MAX_RESULTS = 4;
const BENCH_SEARCH_LIMIT = 8;
const BENCH_SEARCH_RESULT_CHARS = 6_000;
const BENCH_FETCH_MAX_CHARS = 8_000;
const BENCH_FETCH_RESULT_CHARS = 10_000;
const BENCH_MAX_TOOL_CALLS = 8;

class BenchToolRegistry extends ToolRegistry {
  private calls = 0;

  override async execute(
    call: Parameters<ToolRegistry["execute"]>[0],
    context: Parameters<ToolRegistry["execute"]>[1]
  ) {
    this.calls += 1;
    if (this.calls > BENCH_MAX_TOOL_CALLS) {
      return {
        callId: call.id,
        name: call.name,
        content:
          "已达到本次任务的工具调用上限，请不要再调用工具，立即基于已有信息给出最终答案。",
        isError: true,
        durationMs: 0
      };
    }
    return super.execute(call, context);
  }
}

const HARNESS_MODE_PROMPT = `你正在以非交互方式完成一个信息查证任务，最后一条消息就是提交给评测的答案。

要求：
1. 直接作答，不反问、不等待确认；使用与任务相同的语言，先给结论，再给关键依据和来源链接，答案尽量简短。
2. 先 web_search 找权威来源，再 web_fetch 打开最相关的一到三个页面核实正文；不要只凭搜索摘要下结论，不要编造链接、数据或抓取结果。
3. 效率优先：同一事实不要反复搜索，整个任务尽量控制在 4 次搜索、3 次抓取以内；同一 URL 只抓取一次；互不依赖的搜索或网页可在同一轮并行调用；信息足够就立即作答。
4. 题目带截止日期时，优先找与该日期匹配的来源或历史快照；只能拿到实时数据时，注明数据抓取时间，不要断言“期间未变化”。
5. 题目涉及多个人物或多个对象时，逐一给出明确结论，并指出最可能被问及的那个。
6. 不要提到跑分、harness、评测协议或内部实现。`;

interface BenchOptions {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  maxSteps: number;
  prompt: string;
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(50, Math.max(1, Math.trunc(parsed)));
}

function parseArgs(args: readonly string[], env: NodeJS.ProcessEnv): BenchOptions {
  let baseUrl: string | undefined;
  let apiKey: string | undefined;
  let model: string | undefined;
  let maxSteps = parsePositiveInteger(env.HAJIMI_BENCH_MAX_STEPS, DEFAULT_MAX_STEPS);
  const promptParts: string[] = [];
  let afterPrompt = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (afterPrompt) {
      promptParts.push(arg);
      continue;
    }
    if (arg === "prompt") {
      afterPrompt = true;
      continue;
    }
    if (arg === "--baseurl" || arg === "--base-url") {
      baseUrl = args[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--key" || arg === "--api-key") {
      apiKey = args[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--model") {
      model = args[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--max-steps") {
      maxSteps = parsePositiveInteger(args[index + 1], maxSteps);
      index += 1;
      continue;
    }
    promptParts.push(arg);
  }

  return {
    baseUrl: (baseUrl ?? env.HAJIMI_BENCH_BASE_URL)?.trim() || undefined,
    apiKey: (apiKey ?? env.HAJIMI_BENCH_API_KEY)?.trim() || undefined,
    model: (model ?? env.HAJIMI_BENCH_MODEL ?? env.DEEPSEEK_MODEL)?.trim() || DEFAULT_MODEL,
    maxSteps,
    prompt: promptParts.join(" ").trim()
  };
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const suffix = "/chat/completions";
  return trimmed.endsWith(suffix)
    ? trimmed.slice(0, -suffix.length)
    : trimmed;
}

function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let result = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    result = result.split(secret).join("[redacted]");
  }
  return result;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  // Playwright/crawler progress uses console.log; keep stdout reserved for the
  // single <hb_result> submission line.
  console.log = (...args: unknown[]): void => {
    process.stderr.write(
      args
        .map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
        .join(" ") + "\n"
    );
  };

  loadEnvFile();
  const options = parseArgs(process.argv.slice(2), process.env);
  const cwd = process.cwd();
  const tracePath = path.resolve(cwd, ".hajimi-trace.jsonl");
  const startedAt = Date.now();
  const events: SessionRecord[] = [];
  const secrets = [options.apiKey];
  let systemPrompt = "哈吉米-Agent 跑分适配器";
  let answer = "";

  try {
    if (!options.prompt) {
      answer = "没有收到任务 prompt。";
    } else if (!options.baseUrl || !options.apiKey) {
      answer = "适配器启动参数缺少 --baseurl 或 --key，无法调用模型。";
    } else {
      systemPrompt = HARNESS_MODE_PROMPT;
      const baseUrl = normalizeBaseUrl(options.baseUrl);
      const provider = new OpenAiCompatibleProvider({
        name: "bench",
        apiKey: options.apiKey,
        baseUrl,
        model: options.model!
      });
      process.stderr.write(
        `[bench] model=${options.model} promptChars=${options.prompt.length}\n`
      );

      const loop = new AgentLoop({
        provider,
        tools: new BenchToolRegistry(),
        systemPrompt,
        plugins: [
          createWebSearchPlugin({
            defaultMaxResults: BENCH_SEARCH_MAX_RESULTS,
            maxResultsLimit: BENCH_SEARCH_LIMIT,
            maxResultChars: BENCH_SEARCH_RESULT_CHARS,
            allowContent: false
          }),
          createWebFetchPlugin({
            defaultMaxChars: BENCH_FETCH_MAX_CHARS,
            maxResultChars: BENCH_FETCH_RESULT_CHARS,
            compact: true
          })
        ],
        maxSteps: options.maxSteps,
        sessionDirectory: path.resolve(
          __dirname,
          "../../..",
          "data",
          "agent-sessions"
        ),
        onEvent: (event) => {
          events.push(event);
        }
      });
      const result = await loop.run(options.prompt);
      answer = result.output;
      process.stderr.write(
        `[bench] steps=${result.steps} tokens=${result.usage.totalTokens}\n`
      );
    }
  } catch (error) {
    const message = redact(errorMessage(error), secrets);
    process.stderr.write(`[bench] agent failed: ${message}\n`);
    answer = `任务执行失败：${message}`;
  }

  answer = redact(answer, secrets);
  const records = buildHarnessTrace({
    systemPrompt,
    userPrompt: options.prompt || "(empty prompt)",
    events,
    startedAt
  });
  try {
    await writeFile(tracePath, serializeHarnessTrace(records), "utf8");
  } catch (error) {
    process.stderr.write(
      `[bench] failed to write trace: ${redact(errorMessage(error), secrets)}\n`
    );
  }

  const outputs = await collectHarnessOutputs(cwd, [tracePath]);
  const submission = buildHarnessSubmission({
    answer,
    trace: tracePath,
    outputs
  });
  await new Promise<void>((resolve) => {
    process.stdout.write(submission + "\n", () => resolve());
  });
  process.exit(0);
}

void main();