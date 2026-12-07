import type { ToolExecutionResult } from "../../agent/types";
import type { ToolCall } from "../../llm/types";
import type {
  Observation,
  ToolMemoryEntry,
  ToolMemoryMetrics,
  ToolMemoryProvenance
} from "./types";
import { asFiniteNumber, clamp, isRecord } from "./utils";

const MAX_LESSON_CHARS = 200;

function safeSegment(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return normalized || "unknown";
}

function hostFromUrl(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase() || "unknown";
  } catch {
    return "unknown";
  }
}

function detectLanguage(text: string): string {
  return /[㐀-鿿]/.test(text) ? "zh" : "en";
}

function parseJsonContent(
  content: string
): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function buildLesson(tool: string, entry: ToolMemoryEntry): string {
  const successRate =
    asFiniteNumber(entry.outcome.metrics.successRate) ??
    (entry.outcome.success ? 1 : 0);
  const averageDuration =
    asFiniteNumber(entry.outcome.metrics.avgDurationMs) ??
    entry.outcome.durationMs;
  return `${tool} ${entry.scope}：${entry.observations} 次调用，成功率 ${Math.round(
    clamp(successRate, 0, 1) * 100
  )}%，平均 ${Math.round(averageDuration)} ms`.slice(0, MAX_LESSON_CHARS);
}

/** `.dsh` is editable, so hint text is flattened to one bounded line. */
export function sanitizeLesson(text: string): string {
  return text
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g,
      " "
    )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LESSON_CHARS);
}

export function extractObservation(
  call: ToolCall,
  result: ToolExecutionResult,
  argsFingerprint: string,
  provenance: ToolMemoryProvenance
): Observation {
  const args: Record<string, unknown> = call.arguments ?? {};
  const base = {
    tool: call.name,
    argsFingerprint,
    success: !result.isError,
    durationMs: Math.max(0, result.durationMs),
    provenance
  };

  if (call.name === "web_search") {
    const parsed = parseJsonContent(result.content);
    const query = typeof args.query === "string" ? args.query : "";
    const topic =
      args.topic === "news" || args.topic === "finance" ? args.topic : "general";
    const language = detectLanguage(query);
    const provider =
      typeof parsed?.provider === "string" ? parsed.provider : "unknown";
    const results = Array.isArray(parsed?.results) ? parsed.results : undefined;
    const metrics: ToolMemoryMetrics = {
      includeContent: args.includeContent === true
    };
    if (results) {
      metrics.resultCount = results.length;
      metrics.emptyContent = results.length === 0;
    }
    return {
      ...base,
      scope: `web_search.${topic}.${language}`,
      contextTags: [topic, language, provider],
      metrics
    };
  }

  if (call.name === "web_fetch") {
    const parsed = parseJsonContent(result.content);
    const host = hostFromUrl(typeof args.url === "string" ? args.url : "");
    const provider =
      typeof parsed?.provider === "string"
        ? parsed.provider
        : result.isError
          ? "error"
          : "unknown";
    const contentType =
      typeof parsed?.contentType === "string" ? parsed.contentType : "";
    const typeClass = contentType
      ? contentType.split(";")[0]?.split("/").pop()?.trim() || "unknown"
      : "unknown";
    const metrics: ToolMemoryMetrics = {};
    const status = asFiniteNumber(parsed?.status);
    if (status !== undefined) metrics.status = status;
    const contentLength = asFiniteNumber(parsed?.contentLength);
    if (contentLength !== undefined) metrics.contentLength = contentLength;
    if (typeof parsed?.truncated === "boolean") {
      metrics.truncated = parsed.truncated;
    }
    if (typeof parsed?.content === "string") {
      metrics.emptyContent = parsed.content.trim().length === 0;
    }
    return {
      ...base,
      scope: `web_fetch.${safeSegment(provider)}.${safeSegment(host)}`,
      contextTags: [provider, host, typeClass],
      metrics
    };
  }

  if (call.name === "crawl_url") {
    const parsed = parseJsonContent(result.content);
    const kind =
      typeof parsed?.kind === "string"
        ? parsed.kind
        : result.isError
          ? "error"
          : "unknown";
    const sourceName =
      typeof parsed?.sourceName === "string" ? parsed.sourceName : "unknown";
    const host = hostFromUrl(typeof args.url === "string" ? args.url : "");
    const metrics: ToolMemoryMetrics = {};
    const rowCount = asFiniteNumber(parsed?.rowCount);
    if (rowCount !== undefined) metrics.rowCount = rowCount;
    const pages = asFiniteNumber(args.pages);
    if (pages !== undefined) metrics.pagesRequested = pages;
    return {
      ...base,
      scope: `crawl_url.${safeSegment(kind)}`,
      contextTags: [kind, sourceName, host],
      metrics
    };
  }

  return {
    ...base,
    scope: safeSegment(call.name),
    contextTags: [],
    metrics: { contentLength: result.content.length }
  };
}