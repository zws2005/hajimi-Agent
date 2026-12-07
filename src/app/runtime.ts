import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { AgentLoop } from "../core/agent-loop";
import { createCrawlerTools } from "../core/agent-loop/crawler-tools";
import {
  selectProvider,
  type ChatMessage,
  type SelectProviderOptions,
  type TurnTokenUsage
} from "../core/llm";
import type { SessionRecord } from "../core/session/types";
import { WebSearchService, type SearchResponse } from "../core/websearch";
import { crawlUrl as crawlUrlTask, type UrlCrawlResult } from "../crawler";
import { WebFetchService, type WebFetchResult } from "../core/web-fetch";
import {
  defaultToolMemoryStateDirectory,
  readToolMemorySnapshot,
  type ToolMemorySnapshot
} from "../core/plugins/tool-experience-memory";
import { loadConfig, type AppConfig } from "./config";
import { createAppPresetRegistry } from "./presets";
import { TraceWriter } from "./trace";

export interface WebSearchRunResult {
  response: SearchResponse;
  trace: string[];
}

export interface AgentRunSummary {
  output: string;
  steps: number;
  sessionPath: string;
  provider: string;
  model: string;
  messages: ChatMessage[];
  usage: TurnTokenUsage;
}

export interface SessionSummary {
  id: string;
  path: string;
  createdAt: string;
  updatedAt: string;
  input: string;
  output: string;
  recordCount: number;
}

export interface LoadedSession {
  summary: SessionSummary;
  records: SessionRecord[];
  lines: string[];
}

export type AgentTraceHandler = (line: string) => void;

function parseSessionRecords(content: string): SessionRecord[] {
  const records: SessionRecord[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as SessionRecord);
    } catch {
      // A damaged line must not prevent viewing the rest of a session.
    }
  }
  return records;
}

function sessionSummary(
  id: string,
  file: string,
  fallbackUpdatedAt: string,
  records: readonly SessionRecord[]
): SessionSummary {
  const created = records.find((record) => record.type === "session/created");
  const user = records.find((record) => record.type === "user/message");
  const turn = records.find((record) => record.type === "turn/start");
  const output = [...records]
    .reverse()
    .find(
      (record) =>
        record.type === "turn/end" ||
        (record.type === "assistant/message" && record.message.content.trim())
    );
  const input =
    user?.type === "user/message"
      ? user.message.content
      : turn?.type === "turn/start"
        ? turn.input
        : "";
  const result =
    output?.type === "turn/end"
      ? output.output
      : output?.type === "assistant/message"
        ? output.message.content
        : "";
  return {
    id,
    path: file,
    createdAt:
      created?.type === "session/created" ? created.header.createdAt : "",
    updatedAt: records.at(-1)?.at || fallbackUpdatedAt,
    input: input.replace(/\s+/g, " ").trim(),
    output: result.replace(/\s+/g, " ").trim(),
    recordCount: records.length
  };
}

export function formatSessionRecords(
  records: readonly SessionRecord[],
  includeProcess = true
): string[] {
  const lines: string[] = [];
  for (const record of records) {
    if (record.type === "user/message" && record.message.content.trim()) {
      lines.push(`用户:\n${record.message.content.trim()}`, "");
    } else if (
      record.type === "assistant/message" &&
      record.message.content.trim()
    ) {
      lines.push(`助手:\n${record.message.content.trim()}`, "");
    } else if (includeProcess && record.type === "tool/call") {
      lines.push(
        `● ${record.call.name} ${JSON.stringify(record.call.arguments)}`
      );
    } else if (includeProcess && record.type === "tool/result") {
      lines.push(
        `${record.result.isError ? "✖" : "✔"} ${record.result.name} ${record.result.durationMs} ms`
      );
    } else if (includeProcess && record.type === "turn/end") {
      lines.push(`本轮完成 · ${record.steps} steps`, "");
    }
  }
  return lines;
}

export class AppRuntime {
  readonly config: AppConfig;
  readonly trace: TraceWriter;
  readonly webSearch = new WebSearchService();
  readonly webFetchService = new WebFetchService();

  constructor(config = loadConfig()) {
    this.config = config;
    this.trace = new TraceWriter(config.traceDir);
  }

  async runAgent(
    task: string,
    onTrace?: AgentTraceHandler,
    signal?: AbortSignal,
    history: readonly ChatMessage[] = [],
    providerOptions: SelectProviderOptions = {}
  ): Promise<AgentRunSummary> {
    const provider = selectProvider(providerOptions);
    const preset = createAppPresetRegistry({
      webSearchService: this.webSearch,
      webFetchService: this.webFetchService,
      memoryStateDirectory: defaultToolMemoryStateDirectory(),
      onWebSearchTrace: (type, data) => {
        void this.trace.record(type, data);
      },
      onWebFetchTrace: (type, data) => {
        void this.trace.record(type, data);
      },
      onToolMemoryTrace: (type, data) => {
        void this.trace.record(type, data);
      }
    }).get("research");
    const tools = createCrawlerTools();
    const model =
      providerOptions.model ??
      (provider.name === "bailian"
        ? process.env.DASHSCOPE_MODEL ?? process.env.BAILIAN_MODEL ?? "qwen4-max"
        : provider.name === "deepseek"
          ? process.env.DEEPSEEK_MODEL ?? "deepseek-chat"
          : "demo");

    await this.trace.record("agent/start", {
      task,
      provider: provider.name,
      model,
      preset: preset.id,
      historyMessages: history.length
    });

    try {
      const loop = new AgentLoop({
        provider,
        tools,
        systemPrompt: preset.systemPrompt,
        plugins: preset.plugins,
        maxSteps: 20,
        history,
        onEvent: (event: SessionRecord) => {
          if (event.type === "tool/call") {
            onTrace?.(`● ${event.call.name} ${JSON.stringify(event.call.arguments)}`);
          } else if (event.type === "tool/result") {
            onTrace?.(
              `${event.result.isError ? "✖" : "✔"} ${event.result.name} ${event.result.durationMs} ms`
            );
          }
        }
      });
      const result = await loop.run(task, signal);
      await this.trace.record("agent/end", {
        provider: provider.name,
        model,
        steps: result.steps,
        session: result.logPath,
        usage: result.usage
      });
      return {
        output: result.output,
        steps: result.steps,
        sessionPath: result.logPath,
        provider: provider.name,
        model,
        messages: result.messages.filter((message) => message.role !== "system"),
        usage: result.usage
      };
    } catch (error) {
      await this.trace.record("agent/error", {
        provider: provider.name,
        model,
        message: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  async searchWeb(
    query: string,
    limit = 3,
    signal?: AbortSignal
  ): Promise<WebSearchRunResult> {
    const trace: string[] = [
      `websearch/start query="${query}" limit=${limit}`,
      `websearch/provider provider=${this.webSearch.name}`
    ];
    await this.trace.record("websearch/start", { query, limit });
    await this.trace.record("websearch/provider", { provider: this.webSearch.name });
    const startedAt = Date.now();

    try {
      trace.push(`websearch/request query="${query}" limit=${limit}`);
      await this.trace.record("websearch/request", { query, limit });
      const response = await this.webSearch.search(query, { limit, signal });
      const durationMs = Date.now() - startedAt;
      trace.push(
        `websearch/response provider=${response.provider} results=${response.results.length} durationMs=${durationMs}`
      );
      response.results.forEach((result, index) => {
        trace.push(`websearch/result #${index + 1} ${result.title}`);
      });
      await this.trace.record("websearch/response", {
        query,
        provider: response.provider,
        results: response.results.length,
        durationMs
      });
      return { response, trace };
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      trace.push(`websearch/error durationMs=${durationMs}`);
      await this.trace.record("websearch/error", {
        query,
        durationMs,
        message: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  async crawlUrl(
    url: string,
    onProgress?: (message: string) => void,
    options: {
      pages?: number;
      pageSize?: number;
      delayMs?: number;
      compact?: boolean;
    } = {},
    signal?: AbortSignal
  ): Promise<UrlCrawlResult> {
    await this.trace.record("crawl/start", { url, ...options });
    try {
      const result = await crawlUrlTask(url, { ...options, onProgress, signal });
      await this.trace.record("crawl/end", {
        requestedUrl: result.requestedUrl,
        finalUrl: result.finalUrl,
        sourceName: result.sourceName,
        outputPath: result.outputPath,
        rowCount: result.rowCount
      });
      return result;
    } catch (error) {
      await this.trace.record("crawl/error", {
        url,
        message: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  async webFetch(
    url: string,
    maxChars = 40_000,
    onProgress?: (message: string) => void,
    signal?: AbortSignal
  ): Promise<WebFetchResult> {
    onProgress?.(`[web-fetch] GET ${url}`);
    const startedAt = Date.now();
    await this.trace.record("webfetch/start", { url, maxChars });
    await this.trace.record("webfetch/provider", {
      provider: this.webFetchService.name
    });
    try {
      const result = await this.webFetchService.fetch(url, { maxChars, signal });
      onProgress?.(
        `[web-fetch] ${result.status} · ${result.finalUrl} · ${result.contentLength} chars`
      );
      await this.trace.record("webfetch/response", {
        requestedUrl: result.requestedUrl,
        finalUrl: result.finalUrl,
        status: result.status,
        contentType: result.contentType,
        contentLength: result.contentLength,
        imageCount: result.images.length,
        truncated: result.truncated,
        durationMs: Date.now() - startedAt
      });
      return result;
    } catch (error) {
      const cancelled = signal?.aborted === true;
      onProgress?.(cancelled ? "[web-fetch] 已取消" : "[web-fetch] failed");
      await this.trace.record("webfetch/error", {
        url,
        durationMs: Date.now() - startedAt,
        message: cancelled
          ? "cancelled"
          : error instanceof Error
            ? error.message
            : String(error)
      });
      throw error;
    }
  }

  async latestTrace(limit = 20): Promise<{ file: string; lines: string[] } | null> {
    return this.trace.latestPreview(limit);
  }

  async toolMemorySnapshot(): Promise<ToolMemorySnapshot> {
    return readToolMemorySnapshot({
      stateDirectory: defaultToolMemoryStateDirectory()
    });
  }

  async listSessions(limit = 20): Promise<SessionSummary[]> {
    let entries;
    try {
      entries = await readdir(this.config.sessionDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const summaries: Array<SessionSummary & { modifiedMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const file = path.join(this.config.sessionDir, entry.name);
      try {
        const [content, fileStat] = await Promise.all([
          readFile(file, "utf8"),
          stat(file)
        ]);
        const records = parseSessionRecords(content);
        summaries.push({
          ...sessionSummary(
            entry.name.slice(0, -".jsonl".length),
            file,
            fileStat.mtime.toISOString(),
            records
          ),
          modifiedMs: fileStat.mtimeMs
        });
      } catch {
        // Skip unreadable sessions without blocking the history list.
      }
    }
    return summaries
      .sort((left, right) => right.modifiedMs - left.modifiedMs)
      .slice(0, Math.max(1, limit))
      .map(({ modifiedMs: _modifiedMs, ...summary }) => summary);
  }

  async loadSession(
    identifier = "latest",
    includeProcess = true
  ): Promise<LoadedSession | null> {
    const sessions = await this.listSessions(100);
    if (sessions.length === 0) return null;
    const selected =
      identifier === "latest"
        ? sessions[0]
        : sessions.find(
            (session) =>
              session.id === identifier ||
              path.basename(session.path, ".jsonl") === identifier
          );
    if (!selected) return null;
    const content = await readFile(selected.path, "utf8");
    const records = parseSessionRecords(content);
    return {
      summary: selected,
      records,
      lines: formatSessionRecords(records, includeProcess)
    };
  }

}
