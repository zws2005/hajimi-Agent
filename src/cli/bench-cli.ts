#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { loadEnvFile } from "../app/env";
import { createAppPresetRegistry } from "../app/presets";
import {
  buildHarnessSubmission,
  buildHarnessTrace,
  collectHarnessOutputs,
  serializeHarnessTrace
} from "../bench/protocol";
import { AgentLoop } from "../core/agent-loop";
import { createCrawlerTools } from "../core/agent-loop/crawler-tools";
import { OpenAiCompatibleProvider } from "../core/llm";
import { defaultToolMemoryStateDirectory } from "../core/plugins/tool-experience-memory";
import type { SessionRecord } from "../core/session/types";

const DEFAULT_MODEL = "deepseek-chat";
const DEFAULT_MAX_STEPS = 20;

const HARNESS_MODE_PROMPT = `你正在以非交互方式执行一个跑分任务。
规则：
1. 直接完成用户任务，最后一条消息就是提交给评测的最终答案；不要反问，不要等待用户确认。
2. 使用与任务相同的语言作答。
3. 需要外部信息时调用工具核实，不要编造链接、数据或抓取结果。
4. 需要保存文件时写入当前工作目录；crawl_url 的采集结果会自动保存在当前目录的 data/pages/ 下。
5. 答案中给出结论和关键依据，不要提到跑分、harness、评测协议或内部实现。`;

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
      const preset = createAppPresetRegistry({
        memoryStateDirectory: defaultToolMemoryStateDirectory()
      }).get("research");
      systemPrompt = `${preset.systemPrompt}\n\n${HARNESS_MODE_PROMPT}`;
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
        tools: createCrawlerTools(),
        systemPrompt,
        plugins: preset.plugins,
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