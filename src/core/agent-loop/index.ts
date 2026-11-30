import { randomUUID } from "node:crypto";
import type { ToolExecutionResult, ToolRegistry } from "../agent";
import type { LlmProvider } from "../llm";
import type { ChatMessage, ToolCall } from "../llm/types";
import { PluginRegistry } from "../plugins/providers/deepseek";
import type { AgentPlugin } from "../plugins/providers/deepseek";
import { SessionLog } from "../session";
import type { SessionRecord } from "../session/types";

export interface AgentLoopOptions {
  provider: LlmProvider;
  tools: ToolRegistry;
  systemPrompt?: string;
  maxSteps?: number;
  sessionDirectory?: string;
  onEvent?: (record: SessionRecord) => void;
  plugins?: readonly AgentPlugin[];
  history?: readonly ChatMessage[];
}

export interface AgentRunResult {
  output: string;
  steps: number;
  session: SessionLog;
  logPath: string;
  messages: ChatMessage[];
}

const DEFAULT_SYSTEM_PROMPT = `你是一个网页爬虫 Agent。
你可以调用工具读取网页内容，或将单网址采集结果保存到 data/pages/。
规则：
1. 只根据工具返回的事实回答，不要编造抓取结果。
2. 只读阅读网页时使用 web_fetch；需要保存结果时使用 crawl_url。
3. 需要网页数据时先调用工具。
4. 工具失败时说明失败原因，不要假装成功。
5. 任务完成后用中文给出简洁总结。`;

export class AgentLoop {
  private readonly provider: LlmProvider;
  private readonly tools: ToolRegistry;
  private readonly systemPrompt: string;
  private readonly maxSteps: number;
  private readonly sessionDirectory?: string;
  private readonly onEvent?: (record: SessionRecord) => void;
  private readonly plugins: readonly AgentPlugin[];
  private readonly history: readonly ChatMessage[];

  constructor(options: AgentLoopOptions) {
    this.provider = options.provider;
    this.tools = options.tools;
    this.systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.maxSteps = Math.max(1, options.maxSteps ?? 8);
    this.sessionDirectory = options.sessionDirectory;
    this.onEvent = options.onEvent;
    this.plugins = options.plugins ?? [];
    this.history = options.history ?? [];
  }

  async run(
    input: string,
    signal = new AbortController().signal
  ): Promise<AgentRunResult> {
    const turnId = randomUUID();
    const session = new SessionLog({ cwd: process.cwd(), onEvent: this.onEvent });
    const plugins = new PluginRegistry(session, this.tools);
    const userMessage: ChatMessage = { role: "user", content: input };
    const messages: ChatMessage[] = [
      { role: "system", content: this.systemPrompt },
      ...this.history.filter((message) => message.role !== "system"),
      userMessage
    ];

    session.append({ type: "turn/start", turnId, input });
    session.append({ type: "user/message", message: userMessage });

    let persisted = false;
    try {
      await plugins.setup(this.plugins);

      for (let step = 1; step <= this.maxSteps; step += 1) {
        if (signal.aborted) throw new Error("agent run cancelled");
        await plugins.emit("before-step", { step, messages });

        const response = await this.provider.complete({
          messages,
          tools: this.tools.schemas(),
          signal
        });
        const assistant: ChatMessage = {
          role: "assistant",
          content: response.content,
          ...(response.toolCalls.length > 0 ? { toolCalls: [...response.toolCalls] } : {})
        };
        messages.push(assistant);
        session.append({ type: "assistant/message", message: assistant });

        if (response.toolCalls.length === 0) {
          session.append({ type: "turn/end", turnId, output: response.content, steps: step });
          await plugins.emit("after-turn", { output: response.content, steps: step });
          const logPath = await session.persist(this.sessionDirectory);
          persisted = true;
          return { output: response.content, steps: step, session, logPath, messages };
        }

        for (const call of response.toolCalls) {
          const result = await this.executeCall(call, session, messages, signal);
          await plugins.emit("after-tool", { call, result });
        }
      }

      throw new Error(`agent exceeded maximum steps: ${this.maxSteps}`);
    } catch (error) {
      if (!persisted) {
        await session.persist(this.sessionDirectory).catch(() => undefined);
      }
      throw error;
    } finally {
      await plugins.dispose();
    }
  }

  private async executeCall(
    call: ToolCall,
    session: SessionLog,
    messages: ChatMessage[],
    signal: AbortSignal
  ): Promise<ToolExecutionResult> {
    session.append({ type: "tool/call", call });
    const result = await this.tools.execute(call, { sessionId: session.id, signal });
    session.append({ type: "tool/result", result });
    messages.push({
      role: "tool",
      content: result.content,
      toolCallId: call.id,
      name: call.name
    });
    return result;
  }
}
