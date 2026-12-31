import { randomUUID } from "node:crypto";
import type { ToolExecutionResult, ToolRegistry } from "../agent";
import type { LlmProvider } from "../llm";
import type { ChatMessage, LlmResponse, TokenUsage, ToolCall, TurnTokenUsage } from "../llm/types";
import { PluginRegistry } from "../plugins/providers/deepseek";
import type { AgentHookResult, AgentPlugin } from "../plugins/providers/deepseek";
import { SessionLog } from "../session";
import type { SessionRecord } from "../session/types";
import { canonicalizeUrl } from "../source-quality";
import { condenseToolResult } from "./evidence";

export interface AgentLoopOptions {
  provider: LlmProvider;
  tools: ToolRegistry;
  systemPrompt?: string;
  maxSteps?: number;
  sessionDirectory?: string;
  onEvent?: (record: SessionRecord) => void;
  plugins?: readonly AgentPlugin[];
  history?: readonly ChatMessage[];
  /** Approximate character budget for prior conversation sent to the model. */
  historyCharBudget?: number;
  /** Images attached to the user message (URLs or data URIs). */
  userImages?: readonly string[];
  /** Minimum tool calls required before a final answer is accepted. */
  minToolCalls?: number;
  /** Maximum tool calls before a final answer is forced. */
  maxToolCalls?: number;
  /** Wall-clock budget for the tool-use phase before a final answer is forced. */
  maxRunMs?: number;
  /** Wall-clock budget for the entire run, including the final summary. */
  maxTotalMs?: number;
  /** Character budget for messages sent to the model; older tool results are shortened first. */
  maxContextChars?: number;
  /** Expose no tools to the model. */
  disableTools?: boolean;
  /** After a successful web_search, require at least one successful web_fetch before accepting an answer. */
  requireFetchAfterSearch?: boolean;
}

export interface AgentRunResult {
  output: string;
  steps: number;
  session: SessionLog;
  logPath: string;
  messages: ChatMessage[];
  usage: TurnTokenUsage;
}

const DEFAULT_SYSTEM_PROMPT = `你是一个网页爬虫 Agent。
你可以调用工具读取网页内容，或将单网址采集结果保存到 data/pages/。
规则：
1. 只根据工具返回的事实回答，不要编造抓取结果。
2. 只读阅读网页时使用 web_fetch；需要保存结果时使用 crawl_url。
3. 需要网页数据时先调用工具。
4. 工具失败时说明失败原因，不要假装成功。
5. 同一 URL 不要重复抓取；信息足够时立即作答。
6. 任务完成后用中文给出简洁总结。`;

const DEFAULT_HISTORY_CHAR_BUDGET = 32_000;

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function messageCharCount(message: ChatMessage): number {
  let total = message.content.length;
  for (const call of message.toolCalls ?? []) {
    total += call.name.length + safeStringify(call.arguments).length;
  }
  return total;
}

interface TrimmedHistory {
  messages: ChatMessage[];
  omitted: number;
}

/** Keeps the newest complete turns that fit the budget. */
function trimHistory(
  history: readonly ChatMessage[],
  budget: number
): TrimmedHistory {
  const filtered = history.filter((message) => message.role !== "system");
  if (filtered.length === 0) return { messages: [], omitted: 0 };

  const turns: ChatMessage[][] = [];
  for (const message of filtered) {
    if (message.role === "user" || turns.length === 0) {
      turns.push([message]);
    } else {
      turns[turns.length - 1]!.push(message);
    }
  }

  let keptChars = 0;
  let firstKeptTurn = turns.length;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turnChars = turns[index]!.reduce(
      (total, message) => total + messageCharCount(message),
      0
    );
    const isNewestTurn = index === turns.length - 1;
    if (!isNewestTurn && keptChars + turnChars > budget) break;
    keptChars += turnChars;
    firstKeptTurn = index;
  }

  const kept = turns.slice(firstKeptTurn).flat();
  let firstMessage = 0;
  while (firstMessage < kept.length && kept[firstMessage]!.role === "tool") {
    firstMessage += 1;
  }
  const messages = kept.slice(firstMessage);
  return { messages, omitted: filtered.length - messages.length };
}

const MIN_TOOL_RESULT_CHARS = 2_000;
const COMPACTION_MARKER_RESERVE = 48;
const FOCUSED_SUMMARY_MAX_CHARS = 16_000;
const FOCUSED_SUMMARY_SYSTEM_PROMPT =
  "你是研究助手。只依据提供的任务和工具检索结果，给出简洁、准确、有依据的最终答案；使用与任务相同的语言，结论先行，信息不足时明确说明。不要调用工具，不要编造。";

function truncateMiddle(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= COMPACTION_MARKER_RESERVE + 20) {
    return text.slice(0, Math.max(0, limit));
  }
  const keep = limit - COMPACTION_MARKER_RESERVE;
  const headLength = Math.ceil(keep * 0.6);
  const tailLength = keep - headLength;
  const head = text.slice(0, headLength);
  const tail = tailLength > 0 ? text.slice(text.length - tailLength) : "";
  const omitted = text.length - head.length - tail.length;
  return `${head}\n…[上下文已压缩，省略 ${omitted} 字符]…\n${tail}`;
}

/**
 * Shortens the oldest tool results first so the request stays within budget.
 * Tool call/result pairing is preserved; only tool content is trimmed.
 */
function compactMessages(
  messages: readonly ChatMessage[],
  maxChars: number
): readonly ChatMessage[] {
  if (maxChars <= 0) return messages;
  const total = messages.reduce(
    (sum, message) => sum + messageCharCount(message),
    0
  );
  if (total <= maxChars) return messages;
  const compacted = messages.map((message) => ({ ...message }));
  let overflow = total - maxChars;
  for (const message of compacted) {
    if (overflow <= 0) break;
    if (message.role !== "tool" || message.content.length === 0) continue;
    const minimum = Math.min(message.content.length, MIN_TOOL_RESULT_CHARS);
    const shrinkable = message.content.length - minimum;
    if (shrinkable <= 0) continue;
    const reduction = Math.min(shrinkable, overflow);
    const target = message.content.length - reduction;
    const next = truncateMiddle(message.content, target);
    overflow -= message.content.length - next.length;
    message.content = next;
  }
  return compacted;
}

function hasToolEvidence(messages: readonly ChatMessage[], turnStart: number): boolean {
  return messages
    .slice(turnStart)
    .some(
      (message) =>
        message.role === "tool" &&
        !message.toolError &&
        message.content.trim().length > 0
    );
}

/**
 * Builds a much smaller summary request from the task plus excerpts of the
 * most recent tool results, so a summary failure on a full context can still
 * produce a model-written answer instead of raw excerpts.
 */
function buildFocusedSummaryMessages(
  messages: readonly ChatMessage[],
  turnStart: number,
  summaryInstruction: string,
  maxChars: number
): ChatMessage[] | undefined {
  const toolMessages = messages
    .slice(turnStart)
    .filter(
      (message) =>
        message.role === "tool" &&
        !message.toolError &&
        message.content.trim()
    );
  if (toolMessages.length === 0) return undefined;

  const taskMessage = messages[turnStart - 1];
  const task =
    taskMessage?.role === "user" && taskMessage.content.trim()
      ? taskMessage.content.trim()
      : "请基于工具结果回答用户任务。";
  const header = "以下是本次任务已获取的工具结果摘录（按时间顺序，部分内容已截断）：";
  const originalSystem =
    messages[0]?.role === "system" ? messages[0].content : "";
  const baseChars = task.length + summaryInstruction.length + header.length + 200;
  const systemContent =
    originalSystem.length > 0 &&
    originalSystem.length + baseChars <= maxChars * 0.6
      ? originalSystem
      : FOCUSED_SUMMARY_SYSTEM_PROMPT;
  let remaining = maxChars - systemContent.length - baseChars;
  if (remaining < 200) return undefined;

  const snippetLimit = Math.max(800, Math.min(4_000, Math.floor(remaining / 3)));
  const blocks: string[] = [];
  for (let index = toolMessages.length - 1; index >= 0 && remaining >= 100; index -= 1) {
    const content = toolMessages[index]!.content.trim();
    const limit = Math.min(snippetLimit, remaining);
    const snippet = truncateMiddle(content, limit);
    if (!snippet.trim()) continue;
    blocks.unshift(snippet);
    remaining -= snippet.length + 8;
  }
  if (blocks.length === 0) return undefined;

  return [
    { role: "system", content: systemContent },
    {
      role: "user",
      content: `${task}\n\n${header}\n\n${blocks.join("\n\n---\n\n")}\n\n${summaryInstruction}`
    }
  ];
}

function readableExcerpt(content: string, limit: number): string {
  const trimmed = content.trim();
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      if (typeof record.content === "string" && record.content.trim()) {
        return record.content.trim().slice(0, limit);
      }
      if (Array.isArray(record.results)) {
        const lines = record.results
          .slice(0, 3)
          .map((item) => {
            if (!item || typeof item !== "object") return "";
            const result = item as Record<string, unknown>;
            return [result.title, result.snippet]
              .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
              .join(": ");
          })
          .filter(Boolean);
        if (lines.length > 0) return lines.join("\n").slice(0, limit);
      }
      if (typeof record.text === "string" && record.text.trim()) {
        return record.text.trim().slice(0, limit);
      }
    }
  } catch {
    // Plain-text tool results are excerpted verbatim.
  }
  return trimmed.slice(0, limit);
}

function buildFallbackOutput(
  messages: readonly ChatMessage[],
  turnStart: number,
  stopReason: string
): string {
  const current = messages.slice(turnStart);
  const assistant = [...current]
    .reverse()
    .find(
      (message) =>
        message.role === "assistant" &&
        message.content.trim() &&
        (!message.toolCalls || message.toolCalls.length === 0)
    );
  if (assistant) return assistant.content.trim();
  const toolMessages = current.filter(
    (message) =>
      message.role === "tool" &&
      !message.toolError &&
      message.content.trim()
  );
  if (toolMessages.length > 0) {
    return toolMessages
      .slice(-2)
      .map((message) => readableExcerpt(message.content, 700))
      .join("\n\n");
  }
  return `${stopReason}，未能生成最终总结。`;
}

export class AgentLoop {
  private readonly provider: LlmProvider;
  private readonly tools: ToolRegistry;
  private readonly systemPrompt: string;
  private readonly maxSteps: number;
  private readonly sessionDirectory?: string;
  private readonly onEvent?: (record: SessionRecord) => void;
  private readonly plugins: readonly AgentPlugin[];
  private readonly history: readonly ChatMessage[];
  private readonly historyCharBudget: number;
  private readonly userImages: readonly string[];
  private readonly minToolCalls: number;
  private readonly maxToolCalls: number;
  private readonly maxRunMs?: number;
  private readonly maxTotalMs?: number;
  private readonly maxContextChars: number;
  private readonly disableTools: boolean;
  private readonly requireFetchAfterSearch: boolean;

  constructor(options: AgentLoopOptions) {
    this.provider = options.provider;
    this.tools = options.tools;
    this.systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.maxSteps = Math.max(1, options.maxSteps ?? 8);
    this.sessionDirectory = options.sessionDirectory;
    this.onEvent = options.onEvent;
    this.plugins = options.plugins ?? [];
    this.history = options.history ?? [];
    this.historyCharBudget = Math.max(
      0,
      Math.round(options.historyCharBudget ?? DEFAULT_HISTORY_CHAR_BUDGET)
    );
    this.userImages = options.userImages ?? [];
    this.maxToolCalls = Math.max(
      0,
      Math.floor(options.maxToolCalls ?? Number.POSITIVE_INFINITY)
    );
    this.minToolCalls = Math.max(
      0,
      Math.floor(options.minToolCalls ?? 0)
    );
    this.maxRunMs =
      options.maxRunMs !== undefined && options.maxRunMs > 0
        ? options.maxRunMs
        : undefined;
    this.maxTotalMs =
      options.maxTotalMs !== undefined && options.maxTotalMs > 0
        ? options.maxTotalMs
        : undefined;
    this.maxContextChars = Math.max(
      0,
      Math.round(options.maxContextChars ?? 0)
    );
    this.disableTools = options.disableTools ?? false;
    this.requireFetchAfterSearch = options.requireFetchAfterSearch ?? false;
  }

  async run(
    input: string,
    signal = new AbortController().signal
  ): Promise<AgentRunResult> {
    const turnId = randomUUID();
    const session = new SessionLog({ cwd: process.cwd(), onEvent: this.onEvent });
    const plugins = new PluginRegistry(session, this.tools);
    const userMessage: ChatMessage = {
      role: "user",
      content: input,
      ...(this.userImages.length > 0 ? { images: [...this.userImages] } : {})
    };
    const history = trimHistory(this.history, this.historyCharBudget);
    const systemPrompt =
      history.omitted > 0
        ? `${this.systemPrompt}\n\n上下文提示：为控制上下文长度，已省略 ${history.omitted} 条较早的对话消息。`
        : this.systemPrompt;
    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      ...history.messages,
      userMessage
    ];
    const turnMessageStart = messages.length;
    const usage: TurnTokenUsage = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      calls: 0
    };
    const accumulateUsage = (response: { usage?: TokenUsage }): void => {
      usage.calls += 1;
      if (!response.usage) return;
      usage.promptTokens += response.usage.promptTokens;
      usage.completionTokens += response.usage.completionTokens;
      usage.totalTokens += response.usage.totalTokens;
    };

    session.append({ type: "turn/start", turnId, input });
    session.append({ type: "user/message", message: userMessage });

    let persisted = false;
    const runStartedAt = Date.now();
    const toolDeadline =
      this.maxRunMs !== undefined ? runStartedAt + this.maxRunMs : undefined;
    const totalDeadline =
      this.maxTotalMs !== undefined ? runStartedAt + this.maxTotalMs : undefined;
    const totalExpired = (): boolean =>
      totalDeadline !== undefined && Date.now() >= totalDeadline;
    const timeExpired = (): boolean =>
      (toolDeadline !== undefined && Date.now() >= toolDeadline) ||
      totalExpired();
    const stepAbort = new AbortController();
    const summaryAbort = new AbortController();
    const toolAbort = new AbortController();
    const abortStep = (reason: unknown): void => {
      if (!stepAbort.signal.aborted) stepAbort.abort(reason);
    };
    const abortSummary = (reason: unknown): void => {
      if (!summaryAbort.signal.aborted) summaryAbort.abort(reason);
    };
    const abortTools = (reason: unknown): void => {
      if (!toolAbort.signal.aborted) toolAbort.abort(reason);
    };
    const abortAll = (reason: unknown): void => {
      abortStep(reason);
      abortSummary(reason);
      abortTools(reason);
    };
    const abortFromSignal = (): void => {
      abortAll(signal.reason ?? new Error("agent run cancelled"));
    };
    if (signal.aborted) abortFromSignal();
    else signal.addEventListener("abort", abortFromSignal, { once: true });
    let toolDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    if (toolDeadline !== undefined) {
      toolDeadlineTimer = setTimeout(() => {
        if (toolAbort.signal.aborted) return;
        const error = new Error("本次任务时间预算已用尽");
        error.name = "TimeoutError";
        abortTools(error);
      }, Math.max(0, toolDeadline - Date.now()));
    }
    let totalDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    if (totalDeadline !== undefined) {
      totalDeadlineTimer = setTimeout(() => {
        const error = new Error("本次任务总时限已到");
        error.name = "TimeoutError";
        abortAll(error);
      }, Math.max(0, totalDeadline - Date.now()));
    }
    let stepsUsed = 0;
    let toolCallsUsed = 0;
    let successfulSearches = 0;
    let successfulFetches = 0;
    let fetchReminderUsed = false;
    let stopReason = "已达到工具调用步数上限";
    const seenEvidenceUrls = new Set<string>();
    const seenEvidenceBlocks = new Set<string>();
    const seenContentFingerprints = new Map<string, string>();
    const urlFetchCache = new Map<
      string,
      { promise: Promise<ToolExecutionResult>; url: string }
    >();
    try {
      await plugins.setup(this.plugins);

      for (let step = 1; step <= this.maxSteps; step += 1) {
        if (signal.aborted) throw new Error("agent run cancelled");
        stepsUsed = step;
        if (timeExpired()) {
          stopReason = totalExpired()
            ? "已达到本次任务总时限"
            : "已达到本次任务的时间预算";
          break;
        }
        const hookResults = await plugins.emit("before-step", {
          step,
          turnId,
          messages
        });
        this.applySystemGuidance(messages, hookResults);

        let response: LlmResponse;
        try {
          const requestMessages = [
            ...compactMessages(messages, this.maxContextChars)
          ];
          if (step > 1 && !this.disableTools) {
            const remainingSteps = this.maxSteps - step + 1;
            const remainingMs =
              toolDeadline !== undefined ? toolDeadline - Date.now() : undefined;
            const remainingNote =
              remainingMs !== undefined
                ? `，剩余工具时间约 ${Math.max(0, Math.ceil(remainingMs / 1000))} 秒`
                : "";
            const checklistNote =
              step >= 3
                ? "；若本题涉及多个对象、名单或表格，请对照对象/列清单标记已核实项和待核实缺口，优先补齐遗漏项，避免重复已完成的检索"
                : "";
            requestMessages.push({
              role: "user",
              content:
                remainingSteps <= 1
                  ? `进度提示：这是最后一轮可用工具${remainingNote}${checklistNote}；请只检索最关键的缺口，随后直接作答。`
                  : `进度提示：当前第 ${step}/${this.maxSteps} 轮${remainingNote}${checklistNote}；请优先补齐关键事实，避免重复检索。`
            });
          }
          response = await this.provider.complete({
            messages: requestMessages,
            tools: this.disableTools ? [] : this.tools.schemas(),
            signal: stepAbort.signal
          });
        } catch (error) {
          if (signal.aborted) throw error;
          if (stepAbort.signal.aborted || timeExpired()) {
            stopReason = totalExpired()
              ? "已达到本次任务总时限"
              : "已达到本次任务的时间预算";
            break;
          }
          if (!hasToolEvidence(messages, turnMessageStart)) {
            throw error;
          }
          const message = error instanceof Error ? error.message : String(error);
          stopReason = `模型请求失败（${message}）`;
          break;
        }
        accumulateUsage(response);
        if (this.disableTools && response.toolCalls.length > 0) {
          if (!response.content.trim()) {
            if (step < this.maxSteps) {
              const reminder: ChatMessage = {
                role: "user",
                content:
                  "当前没有可用工具，不能调用任何工具；请直接根据题目和已有信息给出最终答案，不要输出工具调用标记。"
              };
              messages.push(reminder);
              session.append({ type: "user/message", message: reminder });
              continue;
            }
            stopReason = "当前未启用工具";
            break;
          }
          response = { ...response, toolCalls: [] };
        }
        const assistant: ChatMessage = {
          role: "assistant",
          content: response.content,
          ...(response.toolCalls.length > 0 ? { toolCalls: [...response.toolCalls] } : {})
        };
        messages.push(assistant);
        session.append({ type: "assistant/message", message: assistant });

        if (response.toolCalls.length === 0) {
          if (
            !this.disableTools &&
            toolCallsUsed < Math.min(this.minToolCalls, this.maxToolCalls)
          ) {
            const reminder: ChatMessage = {
              role: "user",
              content:
                "在给出最终答案前，你必须至少调用一次工具进行检索或核实。请立即调用可用工具，不要直接作答。"
            };
            messages.push(reminder);
            session.append({ type: "user/message", message: reminder });
            continue;
          }
          if (
            this.requireFetchAfterSearch &&
            !fetchReminderUsed &&
            successfulSearches > 0 &&
            successfulFetches === 0 &&
            step < this.maxSteps &&
            !timeExpired() &&
            toolCallsUsed < this.maxToolCalls
          ) {
            fetchReminderUsed = true;
            const reminder: ChatMessage = {
              role: "user",
              content:
                "你已经调用过 web_search，但还没有成功抓取任何原始页面。搜索摘要只能作为线索，不能单独作为结论依据；请从搜索结果中选择最相关的官方或一手链接，调用 web_fetch 打开原文核实关键事实后再作答。若所有链接都无法抓取，再说明未能核实并作答。"
            };
            messages.push(reminder);
            session.append({ type: "user/message", message: reminder });
            continue;
          }
          if (!response.content.trim()) {
            stopReason = "模型返回空内容";
            break;
          }
          session.append({
            type: "turn/end",
            turnId,
            output: response.content,
            steps: step,
            usage: { ...usage }
          });
          await plugins.emit("after-turn", { output: response.content, steps: step, turnId });
          const logPath = await session.persist(this.sessionDirectory);
          persisted = true;
          return {
            output: response.content,
            steps: step,
            session,
            logPath,
            messages,
            usage
          };
        }

        for (const call of response.toolCalls) {
          session.append({ type: "tool/call", call });
        }
        if (timeExpired() || toolCallsUsed >= this.maxToolCalls) {
          stopReason = totalExpired()
            ? "已达到本次任务总时限"
            : timeExpired()
              ? "已达到本次任务的时间预算"
              : "已达到工具调用数量上限";
          this.appendSkippedToolResults(
            response.toolCalls,
            messages,
            session,
            stopReason
          );
          break;
        }
        const results = await Promise.all(
          response.toolCalls.map((call) =>
            this.executeCallWithUrlCache(
              call,
              session,
              toolAbort.signal,
              plugins,
              turnId,
              step,
              messages,
              urlFetchCache
            )
          )
        );
        for (let index = 0; index < response.toolCalls.length; index += 1) {
          const call = response.toolCalls[index]!;
          const rawResult = results[index]!;
          const result = condenseToolResult(rawResult, {
            task: input,
            call,
            seenUrls: seenEvidenceUrls,
            seenBlocks: seenEvidenceBlocks,
            seenContentFingerprints
          });
          session.append({ type: "tool/result", result });
          messages.push({
            role: "tool",
            content: result.content,
            toolCallId: call.id,
            name: call.name,
            ...(result.isError ? { toolError: true } : {})
          });
          await plugins.emit("after-tool", { call, result, turnId, step });
          if (!result.isError && result.content.trim()) {
            if (call.name === "web_search") successfulSearches += 1;
            if (call.name === "web_fetch") successfulFetches += 1;
          }
        }
        toolCallsUsed += response.toolCalls.length;
        if (signal.aborted) throw new Error("agent run cancelled");
        if (toolAbort.signal.aborted || stepAbort.signal.aborted) {
          stopReason = totalExpired()
            ? "已达到本次任务总时限"
            : "已达到本次任务的时间预算";
          break;
        }
        if (toolCallsUsed >= this.maxToolCalls) {
          stopReason = "已达到工具调用数量上限";
          break;
        }
      }

      if (signal.aborted) throw new Error("agent run cancelled");
      const summaryInstructionText =
        `${stopReason}。请不要再调用工具，直接回答用户最初的问题：先给出明确结论，再简要说明关键依据；如果信息不足，请明确说明缺少什么。只总结与问题相关的结论，使用简洁中性的表述，只保留回答所问属性所需的信息；严格按题目要求的格式、字段、列名、顺序和单位/口径输出（名单或表格题按清单逐项核对，不得遗漏或重复要求的时间点、对象或列），无法核实的单元格或条目按要求标为“-”或注明未找到，不得用其他来源、趋势、增长率或常识推算、补全或猜测未直接给出的数值；分类、领域、行业或学科名称使用来源中对应且最具体的标准名称，不要改写、泛化或替换为近义大类；严禁复制、复述或续写工具返回的网页正文、导航或页脚。`;
      const summaryInstruction: ChatMessage = {
        role: "user",
        content: summaryInstructionText
      };
      let summaryResponse: LlmResponse | undefined;
      if (!summaryAbort.signal.aborted && !totalExpired()) {
        try {
          summaryResponse = await this.provider.complete({
            messages: compactMessages(
              [...messages, summaryInstruction],
              this.maxContextChars
            ),
            tools: [],
            signal: summaryAbort.signal
          });
        } catch (error) {
          if (signal.aborted) throw error;
          if (summaryAbort.signal.aborted || totalExpired()) {
            summaryResponse = undefined;
          } else if (!hasToolEvidence(messages, turnMessageStart)) {
            throw error;
          } else {
            const focusedMaxChars =
              this.maxContextChars > 0
                ? Math.min(this.maxContextChars, FOCUSED_SUMMARY_MAX_CHARS)
                : FOCUSED_SUMMARY_MAX_CHARS;
            const focusedMessages = buildFocusedSummaryMessages(
              messages,
              turnMessageStart,
              summaryInstructionText,
              focusedMaxChars
            );
            if (focusedMessages && !summaryAbort.signal.aborted && !totalExpired()) {
              try {
                summaryResponse = await this.provider.complete({
                  messages: focusedMessages,
                  tools: [],
                  signal: summaryAbort.signal
                });
              } catch (retryError) {
                if (signal.aborted) throw retryError;
                if (
                  !summaryAbort.signal.aborted &&
                  !totalExpired() &&
                  !hasToolEvidence(messages, turnMessageStart)
                ) {
                  throw retryError;
                }
                summaryResponse = undefined;
              }
            }
          }
        }
      }
      if (summaryResponse) {
        accumulateUsage(summaryResponse);
      }
      const summaryText = summaryResponse?.content.trim();
      const summary = summaryText
        ? summaryResponse!.content
        : buildFallbackOutput(messages, turnMessageStart, stopReason);
      const assistant: ChatMessage = { role: "assistant", content: summary };
      messages.push(assistant);
      session.append({ type: "assistant/message", message: assistant });
      session.append({
        type: "turn/end",
        turnId,
        output: summary,
        steps: stepsUsed,
        usage: { ...usage }
      });
      await plugins.emit("after-turn", { output: summary, steps: stepsUsed, turnId });
      const logPath = await session.persist(this.sessionDirectory);
      persisted = true;
      return {
        output: summary,
        steps: stepsUsed,
        session,
        logPath,
        messages,
        usage
      };
    } catch (error) {
      if (!persisted) {
        await session.persist(this.sessionDirectory).catch(() => undefined);
      }
      throw error;
    } finally {
      if (toolDeadlineTimer !== undefined) clearTimeout(toolDeadlineTimer);
      if (totalDeadlineTimer !== undefined) clearTimeout(totalDeadlineTimer);
      signal.removeEventListener("abort", abortFromSignal);
      await plugins.dispose();
    }
  }

  private appendSkippedToolResults(
    calls: readonly ToolCall[],
    messages: ChatMessage[],
    session: SessionLog,
    reason: string
  ): void {
    for (const call of calls) {
      const result: ToolExecutionResult = {
        callId: call.id,
        name: call.name,
        content: `${reason}，未执行该工具调用。`,
        isError: true,
        durationMs: 0
      };
      session.append({ type: "tool/result", result });
      messages.push({
        role: "tool",
        content: result.content,
        toolCallId: call.id,
        name: call.name,
        toolError: true
      });
    }
  }

  private applySystemGuidance(
    messages: ChatMessage[],
    results: readonly AgentHookResult[]
  ): void {
    const system = messages[0];
    if (system?.role !== "system") return;
    const additions: string[] = [];
    for (const result of results) {
      const text = result.systemAppend?.trim();
      if (!text || system.content.includes(text) || additions.includes(text)) {
        continue;
      }
      additions.push(text);
    }
    if (additions.length === 0) return;
    messages[0] = {
      role: "system",
      content: `${system.content}\n\n${additions.join("\n\n")}`
    };
  }

  private async executeCallWithUrlCache(
    call: ToolCall,
    session: SessionLog,
    signal: AbortSignal,
    plugins: PluginRegistry,
    turnId: string,
    step: number,
    messages: readonly ChatMessage[],
    cache: Map<string, { promise: Promise<ToolExecutionResult>; url: string }>
  ): Promise<ToolExecutionResult> {
    if (call.name !== "web_fetch" && call.name !== "crawl_url") {
      return this.executeCall(call, session, signal, plugins, turnId, step, messages);
    }
    const rawUrl = call.arguments?.url;
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
      return this.executeCall(call, session, signal, plugins, turnId, step, messages);
    }
    const canonicalUrl = canonicalizeUrl(rawUrl);
    const key = `${call.name}:${canonicalUrl}`;
    const existing = cache.get(key);
    if (existing) {
      const previous = await existing.promise;
      const duplicateNotice = previous.isError
        ? "同一 URL 本轮已尝试抓取但失败，未重复请求；请更换查询词或改用其他来源，不要重复抓取同一 URL。"
        : "同一 URL 已在本轮抓取过，未重复请求；请直接使用先前的工具结果，不要重复抓取同一 URL；如信息不足请更换查询词或来源。";
      return {
        callId: call.id,
        name: call.name,
        content: JSON.stringify({
          duplicateUrl: true,
          url: existing.url,
          ...(previous.isError ? { previousFailed: true } : {}),
          message: duplicateNotice
        }),
        isError: false,
        durationMs: 0
      };
    }
    const promise = this.executeCall(
      call,
      session,
      signal,
      plugins,
      turnId,
      step,
      messages
    ).catch((error) => {
      cache.delete(key);
      throw error;
    });
    cache.set(key, { promise, url: canonicalUrl });
    return promise;
  }

  private async executeCall(
    call: ToolCall,
    session: SessionLog,
    signal: AbortSignal,
    plugins: PluginRegistry,
    turnId: string,
    step: number,
    messages: readonly ChatMessage[]
  ): Promise<ToolExecutionResult> {
    const hookResults = await plugins.emit("before-tool", {
      call,
      turnId,
      step,
      messages
    });
    const memoryAdvice = hookResults.find(
      (result) => result.memoryAdvice !== undefined
    )?.memoryAdvice;
    return this.tools.execute(call, {
      sessionId: session.id,
      signal,
      ...(memoryAdvice ? { memoryAdvice } : {})
    });
  }
}
