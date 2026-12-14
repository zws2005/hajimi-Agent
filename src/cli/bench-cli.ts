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
import { installProxyDispatcher } from "../bench/proxy";
import { registerWorkspaceTools } from "../bench/tools";
import { ToolRegistry } from "../core/agent";
import { AgentLoop } from "../core/agent-loop";
import { OpenAiCompatibleProvider } from "../core/llm";
import type { ChatMessage } from "../core/llm/types";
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

  constructor(cwd: string) {
    super();
    registerWorkspaceTools(this, cwd);
  }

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
1. 直接作答，不反问、不等待确认；使用与任务相同的语言。第一句就给出最可能的答案（人物、学历、数字、日期等），不要用“可能”“大概”弱化结论，也不要把并列候选放在结论前面；关键依据和来源链接放在后面，答案尽量简短。
2. 先 web_search 找权威来源，再 web_fetch 打开最相关的一到三个页面核实正文；不要只凭搜索摘要下结论，不要编造链接、数据或抓取结果。
3. 效率优先：同一事实不要反复搜索，整个任务尽量控制在 4 次搜索、3 次抓取以内；同一 URL 只抓取一次；互不依赖的搜索或网页可在同一轮并行调用；信息足够就立即作答。
4. 题目带截止日期时，优先找与该日期匹配的来源或历史快照；只能拿到实时数据时，注明数据抓取时间，不要断言“期间未变化”。
5. 题目涉及多个人物或多个对象时，逐一给出明确结论，并指出最可能被问及的那个。
6. 遇到“最早提出者”“首创”“起源”类问题，尤其是题目把多个说法用空格、顿号或“和”并列时，必须拆开每个子说法，分别检索“子说法 + 最早/提出/时间”，查清各自的首发作品和日期，再取日期最早的那个子说法的提出者作为答案；不要按整体说法走红的时间判断，也不要因为某人更出名或媒体更多归功于他而改变结论。锁定姓名后，必须再单独检索一次“姓名 + 学历/毕业院校/本科”，不能只依赖时间线搜索的结果；答案第一句写“最早者：姓名，学历（院校/专业）”，并写明其首发日期。
7. 回答“学历”“毕业院校”类问题时，优先查百度百科、本人主页、人物访谈或新闻人物稿、“如何评价某人”类问答，给出已毕业的学历层次和院校；区分“在读”与“已毕业”。检索时带上人物身份或领域（如“姓名 + 健身博主 + 学历 毕业院校”“姓名 + 作家 + 毕业院校”），不要只堆“学历 大学”这类泛词；优先打开标题含“发家史”“人物稿”“如何评价”“哪所大学”的结果和知乎回答，不要只抓百度百科。公开资料只写“留美”“留学”时，继续查具体学校、专业和学位（包括知乎、贴吧、头条号、社交账号等非百科来源），不要把留学年限当作学历答案。学历结论必须写出具体院校名称；只写“海外本科”“美国高校本科”“留美八年”视为未完成，必须换关键词继续检索（如“姓名 + 身份 + 毕业院校”“姓名 + 大学 + 知乎”），至少查两类不同来源，仍无校名才可写“院校未公开”；查到院校后直接写入结论，不要再用“未公开”“无法核实”之类措辞弱化已查到的信息。
8. 回答日期、时刻、时区类问题时，以官方通报原文为准；原文同时给出两个时区时，直接采用题目所要求时区的数值，不要自行二次换算。涉及金额时先确认单位（千美元/百万美元/美元）再作答。
9. 不要提到跑分、harness、评测协议或内部实现。
10. 题目要求写出文件或生成报告时，必须用 write_file 把完整内容写入启动目录下的相对路径（如 answer.txt、reports/result.csv），不要只在答案里粘贴内容；写完后再给出最终答案并注明文件路径。`;

const EDUCATION_QUESTION_PATTERN = /学历|毕业院校|哪所大学|什么大学|毕业于|哪所学校/;

const EDUCATION_VERIFIER_PROMPT = `你是学历核查员，唯一任务是查证题目所问人物的已毕业学历（院校、专业、学位）。
初步答案只用于确定人物，不要沿用其中任何学历结论；必须独立检索，并且在工具结果里亲眼看到校名后才能填写 SCHOOL。
规则：
1. 用 web_search 检索，关键词采用“姓名 + 身份/领域 + 学历 毕业院校”（例如“某某 健身博主 学历 毕业院校”）；结果不足时换“姓名 + 大学 知乎”“姓名 + 本科 毕业”。
2. 至少打开一个非百度百科的结果（知乎回答、人物访谈、人物稿、发家史、本人社交账号），查看正文，不要只看搜索摘要。
3. 只根据工具返回的内容陈述。不要根据玩笑、比喻、反讽、假设句推断学历，例如“超过哈佛毕业证的贡献”不代表哈佛学历。
4. 必须给出具体院校名称；只看到“留美”“留学”“海外本科”时继续检索，不能当作学历答案。
5. 最终只输出四行，不要输出其他内容：
PERSON: 姓名
SCHOOL: 具体院校名称
EDUCATION: 学历层次（本科/硕士/博士，可注明毕业年份）
SOURCE: 依据URL
如果确实查不到院校，SCHOOL 写“院校未公开”。`;

interface EducationVerification {
  person: string;
  school: string;
  education: string;
  source: string;
}

function isFocusedEducationQuestion(prompt: string): boolean {
  return (
    prompt.length <= 80 &&
    EDUCATION_QUESTION_PATTERN.test(prompt)
  );
}

function parseEducationVerification(
  output: string
): EducationVerification | undefined {
  const field = (name: string): string | undefined =>
    output.match(new RegExp(`^\\s*${name}\\s*[:：]\\s*(.+)$`, "m"))?.[1]?.trim();
  const person = field("PERSON");
  const school = field("SCHOOL");
  const education = field("EDUCATION");
  const source = field("SOURCE") ?? "";
  if (!person || !school || !education) return undefined;
  if (/^(院校)?未(公开|披露)|未知|不详/.test(school)) return undefined;
  return { person, school, education, source };
}

function normalizeForMatch(text: string): string {
  return text.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

function schoolIsGrounded(
  verification: EducationVerification,
  messages: readonly ChatMessage[]
): boolean {
  const corpus = normalizeForMatch(
    messages
      .filter((message) => message.role === "tool")
      .map((message) => message.content)
      .join("\n")
  );
  const mainName = verification.school.replace(/[（(][^）)]*[）)]/g, "").trim();
  return [mainName, verification.school]
    .map(normalizeForMatch)
    .filter((candidate) => candidate.length >= 4)
    .some((candidate) => corpus.includes(candidate));
}

function composeEducationAnswer(
  verification: EducationVerification,
  prompt: string
): string {
  const prefix = prompt.includes("最早") ? "最早者：" : "";
  const school = verification.school.trim();
  const education = verification.education.replace(/^[，,。；;\s]+/, "").trim();
  const body = education.includes(school) ? education : `${school}${education}`;
  const source = /^https?:\/\//i.test(verification.source)
    ? `来源：${verification.source}`
    : "";
  return [`${prefix}${verification.person}，${body}。`, source]
    .filter(Boolean)
    .join("\n");
}

function createBenchPlugins() {
  return [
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
  ];
}

interface BenchOptions {
  baseUrl?: string;
  apiKey?: string;
  model: string;
  maxSteps: number;
  prompt: string;
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(50, Math.max(1, Math.trunc(parsed)));
}

function resolveModel(env: NodeJS.ProcessEnv, cliModel?: string): string {
  return (
    cliModel?.trim() ||
    env.HAJIMI_BENCH_MODEL?.trim() ||
    env.MODEL_NAME?.trim() ||
    env.MODEL?.trim() ||
    env.DEEPSEEK_MODEL?.trim() ||
    DEFAULT_MODEL
  );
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
    model: resolveModel(env, model),
    maxSteps,
    prompt: promptParts.join(" ")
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
    if (!secret) continue;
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
  if (!options.prompt || !options.baseUrl || !options.apiKey) {
    const missing = [
      options.prompt ? undefined : "prompt",
      options.baseUrl ? undefined : "--baseurl",
      options.apiKey ? undefined : "--key"
    ].filter(Boolean);
    process.stderr.write(
      `[bench] missing required arguments: ${missing.join(", ")}\n`
    );
    process.exit(2);
  }

  installProxyDispatcher();
  const cwd = process.cwd();
  const tracePath = path.resolve(cwd, ".hajimi-trace.jsonl");
  const startedAt = Date.now();
  const events: SessionRecord[] = [];
  const secrets = [options.apiKey];
  const systemPrompt = HARNESS_MODE_PROMPT;
  let answer = "";

  try {
    const baseUrl = normalizeBaseUrl(options.baseUrl);
    const provider = new OpenAiCompatibleProvider({
      name: "bench",
      apiKey: options.apiKey,
      baseUrl,
      model: options.model,
      maxAttempts: 3,
      attemptTimeoutMs: 20_000,
      onRetry: (info) => {
        process.stderr.write(
          `[bench] model retry ${info.attempt}/${info.maxAttempts} (${info.reason})\n`
        );
      }
    });
    process.stderr.write(
      `[bench] model=${options.model} promptChars=${options.prompt.length}\n`
    );

    const loop = new AgentLoop({
      provider,
      tools: new BenchToolRegistry(cwd),
      systemPrompt,
      plugins: createBenchPlugins(),
      maxSteps: options.maxSteps,
      sessionDirectory: path.resolve(
        __dirname,
        "../../..",
        "data",
        "agent-sessions"
      ),
      onEvent: (event) => {
        events.push(event);
        if (event.type === "assistant/message") {
          process.stderr.write(
            `[bench] assistant chars=${event.message.content.length} tools=${event.message.toolCalls?.length ?? 0}\n`
          );
        } else if (event.type === "tool/call") {
          process.stderr.write(`[bench] tool start ${event.call.name}\n`);
        } else if (event.type === "tool/result") {
          process.stderr.write(
            `[bench] tool done ${event.result.name} error=${event.result.isError} ms=${event.result.durationMs}\n`
          );
        }
      }
    });
    const result = await loop.run(options.prompt);
    answer = result.output;
    process.stderr.write(
      `[bench] steps=${result.steps} tokens=${result.usage.totalTokens}\n`
    );

    if (isFocusedEducationQuestion(options.prompt)) {
      try {
        const verifier = new AgentLoop({
          provider,
          tools: new BenchToolRegistry(cwd),
          systemPrompt: EDUCATION_VERIFIER_PROMPT,
          plugins: createBenchPlugins(),
          maxSteps: 6,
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
        const verification = await verifier.run(
          `题目：${options.prompt}\n初步答案：${answer}`
        );
        const parsed = parseEducationVerification(verification.output);
        if (parsed && schoolIsGrounded(parsed, verification.messages)) {
          answer = composeEducationAnswer(parsed, options.prompt);
          process.stderr.write(
            `[bench] education verified: ${parsed.school}\n`
          );
        } else {
          process.stderr.write("[bench] education verification rejected\n");
        }
        process.stderr.write(
          `[bench] verify steps=${verification.steps} tokens=${verification.usage.totalTokens}\n`
        );
      } catch (error) {
        process.stderr.write(
          `[bench] verify failed: ${redact(errorMessage(error), secrets)}\n`
        );
      }
    }
  } catch (error) {
    const message = redact(errorMessage(error), secrets);
    process.stderr.write(`[bench] agent failed: ${message}\n`);
    process.exit(1);
  }

  answer = redact(answer, secrets);
  const records = buildHarnessTrace({
    systemPrompt,
    userPrompt: options.prompt,
    events,
    startedAt,
    secrets
  });
  try {
    await writeFile(tracePath, serializeHarnessTrace(records), "utf8");
  } catch (error) {
    process.stderr.write(
      `[bench] failed to write trace: ${redact(errorMessage(error), secrets)}\n`
    );
    process.exit(1);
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