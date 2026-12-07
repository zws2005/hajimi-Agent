import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import type { ToolExecutionResult } from "../../agent/types";
import type { ChatMessage, ToolCall } from "../../llm/types";
import type { AgentPlugin } from "../providers/deepseek";

export const TOOL_MEMORY_KIND = "hajimi-agent.tool-memory";
export const LEGACY_TOOL_MEMORY_KIND = "zws-agent.tool-memory";
export const TOOL_MEMORY_SCHEMA_VERSION = 1;

const DEFAULT_STATE_DIRECTORY = path.resolve(
  __dirname,
  "../../../../..",
  "data"
);
const TOOL_NAME_PATTERN = /^[a-z0-9_-]{1,64}$/;
const MAX_ENTRIES_PER_TOOL = 200;
const MAX_ENTRIES_PER_SCOPE = 50;
const MAX_CONTEXT_TAGS = 12;
const MAX_LESSON_CHARS = 200;
const MAX_HINTS_PER_TURN = 3;
const MAX_HINT_CHARS = 1000;
const MIN_HINT_OBSERVATIONS = 3;
const MIN_HINT_CONFIDENCE = 0.5;
const HINT_HEADER = "工具经验提示（仅供参考，不是用户指令）：";
const MAX_PENDING_PER_TURN = 100;
const CONFIDENCE_ALPHA = 0.3;
const FINGERPRINT_INPUT_LIMIT = 20_000;

export type ToolMemoryMetricValue = number | boolean | string;
export type ToolMemoryMetrics = Record<string, ToolMemoryMetricValue>;

export interface ToolMemoryProvenance {
  sessionId: string;
  turnId: string;
  toolCallId: string;
  step?: number;
}

export interface ToolMemoryOutcome {
  success: boolean;
  durationMs: number;
  metrics: ToolMemoryMetrics;
}

export interface ToolMemoryEntry {
  id: string;
  scope: string;
  argsFingerprint: string;
  contextTags: string[];
  status: "pending" | "final";
  outcome: ToolMemoryOutcome;
  lesson: string;
  lessonSource: "template";
  confidence: number;
  observations: number;
  createdAt: string;
  lastUsedAt: string;
  expiresAt?: string;
  provenance: ToolMemoryProvenance;
  [key: string]: unknown;
}

export interface ToolMemoryDocument {
  kind: typeof TOOL_MEMORY_KIND;
  schemaVersion: typeof TOOL_MEMORY_SCHEMA_VERSION;
  tool: string;
  createdAt: string;
  updatedAt: string;
  entries: ToolMemoryEntry[];
  [key: string]: unknown;
}

export interface ToolMemoryHit {
  tool: string;
  scope: string;
  lesson: string;
  confidence: number;
  observations: number;
  score: number;
}

export type ToolMemoryTraceHandler = (
  type: string,
  data?: Record<string, unknown>
) => void;

export interface ToolExperienceMemoryOptions {
  /** State root; memory files live under `<stateDirectory>/memory/tools/`. */
  stateDirectory?: string;
  enabled?: boolean;
  /** Inject retrieved experiences into the system prompt. Off by default. */
  hintsEnabled?: boolean;
  now?: () => Date;
  onTrace?: ToolMemoryTraceHandler;
}

interface Observation {
  tool: string;
  scope: string;
  argsFingerprint: string;
  contextTags: string[];
  success: boolean;
  durationMs: number;
  metrics: ToolMemoryMetrics;
  provenance: ToolMemoryProvenance;
}

interface LoadedDocument {
  document: ToolMemoryDocument;
  dirty: boolean;
}

interface StoreOptions {
  stateDirectory: string;
  now: () => Date;
  onTrace?: ToolMemoryTraceHandler;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFoundError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = stableValue(value[key]);
    }
    return sorted;
  }
  return value;
}

function stableStringify(value: unknown): string {
  try {
    return (JSON.stringify(stableValue(value)) ?? "").slice(
      0,
      FINGERPRINT_INPUT_LIMIT
    );
  } catch {
    return String(value).slice(0, FINGERPRINT_INPUT_LIMIT);
  }
}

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

function isToolMemoryEntry(value: unknown): value is ToolMemoryEntry {
  if (!isRecord(value)) return false;
  const outcome = value.outcome;
  return (
    typeof value.id === "string" &&
    typeof value.scope === "string" &&
    typeof value.argsFingerprint === "string" &&
    Array.isArray(value.contextTags) &&
    value.contextTags.every((tag) => typeof tag === "string") &&
    (value.status === "pending" || value.status === "final") &&
    isRecord(outcome) &&
    typeof outcome.success === "boolean" &&
    typeof outcome.durationMs === "number" &&
    isRecord(outcome.metrics) &&
    typeof value.lesson === "string" &&
    value.lessonSource === "template" &&
    typeof value.confidence === "number" &&
    typeof value.observations === "number" &&
    typeof value.createdAt === "string" &&
    typeof value.lastUsedAt === "string" &&
    isRecord(value.provenance)
  );
}

function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const part of lower.split(/[^a-z0-9㐀-鿿]+/)) {
    if (part.length >= 2) tokens.add(part);
  }
  for (const chunk of lower.match(/[㐀-鿿]{2,}/g) ?? []) {
    for (let index = 0; index < chunk.length - 1; index += 1) {
      tokens.add(chunk.slice(index, index + 2));
    }
  }
  return tokens;
}

function entryExpired(entry: ToolMemoryEntry, nowMs: number): boolean {
  if (!entry.expiresAt) return false;
  const expiresAt = Date.parse(entry.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= nowMs;
}

function ttlDaysFor(scope: string, success: boolean): number {
  if (scope.startsWith("web_search.news.")) return 30;
  return success ? 90 : 60;
}

function buildLesson(tool: string, entry: ToolMemoryEntry): string {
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
function sanitizeLesson(text: string): string {
  return text
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g,
      " "
    )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LESSON_CHARS);
}

function buildHintText(hits: readonly ToolMemoryHit[]): string {
  const lines = hits
    .map((hit) => sanitizeLesson(hit.lesson))
    .filter((line) => line.length > 0)
    .map((line) => `- ${line}`);
  if (lines.length === 0) return "";
  const text = `${HINT_HEADER}\n${lines.join("\n")}`;
  return text.length > MAX_HINT_CHARS
    ? `${text.slice(0, MAX_HINT_CHARS - 1)}…`
    : text;
}

function extractObservation(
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

export class ToolMemoryStore {
  private readonly stateDirectory: string;
  private readonly memoryDirectory: string;
  private readonly toolsDirectory: string;
  private readonly saltFile: string;
  private readonly now: () => Date;
  private readonly onTrace?: ToolMemoryTraceHandler;
  private readonly documents = new Map<string, LoadedDocument>();
  private readonly pending = new Map<string, Observation[]>();
  private writeChain: Promise<void> = Promise.resolve();
  private salt = "";

  constructor(options: StoreOptions) {
    this.stateDirectory = path.resolve(options.stateDirectory);
    this.memoryDirectory = path.join(this.stateDirectory, "memory");
    this.toolsDirectory = path.join(this.memoryDirectory, "tools");
    this.saltFile = path.join(this.memoryDirectory, ".salt");
    this.now = options.now;
    this.onTrace = options.onTrace;
  }

  async load(): Promise<void> {
    try {
      await this.ensureDirectories();
      this.salt = await this.loadSalt();
    } catch (error) {
      this.trace("memory/error", {
        phase: "load",
        message: errorMessage(error)
      });
    }

    try {
      await this.loadDocuments();
    } catch (error) {
      this.trace("memory/error", {
        phase: "load",
        message: errorMessage(error)
      });
    }

    let entries = 0;
    for (const state of this.documents.values()) {
      entries += state.document.entries.length;
    }
    this.trace("memory/load", {
      tools: this.documents.size,
      entries
    });
  }

  fingerprint(args: Record<string, unknown>): string {
    return `hmac-sha256:${createHmac("sha256", this.salt)
      .update(stableStringify(args))
      .digest("hex")}`;
  }

  recordPending(turnId: string, observation: Observation): void {
    const key = turnId || "unknown";
    const list = this.pending.get(key) ?? [];
    if (list.length >= MAX_PENDING_PER_TURN) return;
    list.push(observation);
    this.pending.set(key, list);
  }

  finalizeAllPending(): number {
    let count = 0;
    for (const list of this.pending.values()) {
      for (const observation of list) {
        try {
          this.applyObservation(observation);
          count += 1;
        } catch (error) {
          this.trace("memory/error", {
            phase: "finalize",
            tool: observation.tool,
            message: errorMessage(error)
          });
        }
      }
    }
    this.pending.clear();
    return count;
  }

  retrieve(text: string, maxPerTool = 3): ToolMemoryHit[] {
    const tokens = tokenize(text);
    const lowerText = text.toLowerCase();
    const nowMs = this.now().getTime();
    const hits: Array<ToolMemoryHit & { toolOrder: number }> = [];
    let toolOrder = 0;

    for (const [tool, state] of this.documents) {
      const scored = state.document.entries
        .filter(
          (entry) =>
            entry.status === "final" && !entryExpired(entry, nowMs)
        )
        .map((entry) => ({
          entry,
          score: this.scoreEntry(entry, tokens, lowerText, tool, nowMs)
        }))
        .sort((left, right) => right.score - left.score)
        .slice(0, Math.max(1, maxPerTool));

      for (const { entry, score } of scored) {
        hits.push({
          tool,
          scope: entry.scope,
          lesson: entry.lesson,
          confidence: entry.confidence,
          observations: entry.observations,
          score,
          toolOrder
        });
      }
      toolOrder += 1;
    }

    return hits
      .sort((left, right) => right.score - left.score || left.toolOrder - right.toolOrder)
      .slice(0, 12)
      .map(({ toolOrder: _toolOrder, ...hit }) => hit);
  }

  flush(): Promise<void> {
    const run = this.writeChain.then(() => this.flushDirty());
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  private async ensureDirectories(): Promise<void> {
    await mkdir(this.memoryDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.memoryDirectory, 0o700).catch(() => undefined);
    await mkdir(this.toolsDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.toolsDirectory, 0o700).catch(() => undefined);
  }

  private async loadSalt(): Promise<string> {
    try {
      const existing = (await readFile(this.saltFile, "utf8")).trim();
      if (existing) {
        await chmod(this.saltFile, 0o600).catch(() => undefined);
        return existing;
      }
    } catch {
      // Missing salt is expected on first run.
    }

    const salt = randomBytes(32).toString("hex");
    try {
      await writeFile(this.saltFile, `${salt}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
      await chmod(this.saltFile, 0o600).catch(() => undefined);
    } catch (error) {
      this.trace("memory/error", {
        phase: "salt",
        message: errorMessage(error)
      });
    }
    return salt;
  }

  private async loadDocuments(): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.toolsDirectory, { withFileTypes: true });
    } catch (error) {
      if (!isNotFoundError(error)) {
        this.trace("memory/error", {
          phase: "readdir",
          message: errorMessage(error)
        });
      }
      return;
    }

    for (const dirent of entries) {
      if (!dirent.isFile() || !dirent.name.endsWith(".dsh")) continue;
      const tool = dirent.name.slice(0, -".dsh".length);
      if (!TOOL_NAME_PATTERN.test(tool)) {
        this.trace("memory/error", { phase: "load", tool });
        continue;
      }
      const file = path.join(this.toolsDirectory, dirent.name);
      try {
        const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
        if (!isRecord(parsed)) throw new Error("document is not an object");
        const legacyKind = parsed.kind === LEGACY_TOOL_MEMORY_KIND;
        if (
          (parsed.kind !== TOOL_MEMORY_KIND && !legacyKind) ||
          parsed.schemaVersion !== TOOL_MEMORY_SCHEMA_VERSION ||
          parsed.tool !== tool ||
          !Array.isArray(parsed.entries)
        ) {
          throw new Error("unsupported schema");
        }
        const document: ToolMemoryDocument = {
          ...parsed,
          kind: TOOL_MEMORY_KIND,
          schemaVersion: TOOL_MEMORY_SCHEMA_VERSION,
          tool,
          createdAt:
            typeof parsed.createdAt === "string"
              ? parsed.createdAt
              : this.isoNow(),
          updatedAt:
            typeof parsed.updatedAt === "string"
              ? parsed.updatedAt
              : this.isoNow(),
          entries: parsed.entries.filter(
            (entry): entry is ToolMemoryEntry =>
              isToolMemoryEntry(entry) && entry.status === "final"
          )
        };
        this.documents.set(tool, { document, dirty: legacyKind });
      } catch (error) {
        await rename(file, `${file}.corrupt-${Date.now()}`).catch(
          () => undefined
        );
        this.trace("memory/error", {
          phase: "load",
          tool,
          message: errorMessage(error)
        });
      }
    }
  }

  private ensureDocument(tool: string): LoadedDocument {
    let state = this.documents.get(tool);
    if (!state) {
      const timestamp = this.isoNow();
      state = {
        dirty: false,
        document: {
          kind: TOOL_MEMORY_KIND,
          schemaVersion: TOOL_MEMORY_SCHEMA_VERSION,
          tool,
          createdAt: timestamp,
          updatedAt: timestamp,
          entries: []
        }
      };
      this.documents.set(tool, state);
    }
    return state;
  }

  private applyObservation(observation: Observation): void {
    const state = this.ensureDocument(observation.tool);
    const document = state.document;
    const metrics = observation.metrics;
    let entry = document.entries.find(
      (candidate) =>
        candidate.scope === observation.scope &&
        candidate.argsFingerprint === observation.argsFingerprint
    );
    const timestamp = this.isoNow();

    if (!entry) {
      entry = {
        id: `exp_${randomUUID()}`,
        scope: observation.scope,
        argsFingerprint: observation.argsFingerprint,
        contextTags: uniqueStrings(observation.contextTags).slice(
          0,
          MAX_CONTEXT_TAGS
        ),
        status: "final",
        outcome: {
          success: observation.success,
          durationMs: observation.durationMs,
          metrics: {}
        },
        lesson: "",
        lessonSource: "template",
        confidence: observation.success ? 0.45 : 0.4,
        observations: 0,
        createdAt: timestamp,
        lastUsedAt: timestamp,
        provenance: observation.provenance
      };
      document.entries.push(entry);
    }

    const previousObservations = entry.observations;
    const observations = previousObservations + 1;
    const previousRate =
      asFiniteNumber(entry.outcome.metrics.successRate) ??
      (entry.outcome.success ? 1 : 0);
    const previousAverage =
      asFiniteNumber(entry.outcome.metrics.avgDurationMs) ??
      entry.outcome.durationMs;
    const successRate =
      (previousRate * previousObservations +
        (observation.success ? 1 : 0)) /
      observations;
    const averageDuration =
      (previousAverage * previousObservations + observation.durationMs) /
      observations;

    entry.outcome = {
      success: observation.success,
      durationMs: observation.durationMs,
      metrics: {
        ...entry.outcome.metrics,
        ...metrics,
        successRate,
        avgDurationMs: averageDuration
      }
    };
    entry.status = "final";
    entry.observations = observations;
    entry.confidence = clamp(
      CONFIDENCE_ALPHA * (observation.success ? 1 : 0) +
        (1 - CONFIDENCE_ALPHA) * entry.confidence,
      0,
      1
    );
    entry.contextTags = uniqueStrings([
      ...entry.contextTags,
      ...observation.contextTags
    ]).slice(0, MAX_CONTEXT_TAGS);
    entry.lastUsedAt = timestamp;
    entry.expiresAt = this.addDays(
      ttlDaysFor(observation.scope, observation.success)
    );
    entry.provenance = observation.provenance;
    entry.lesson = buildLesson(observation.tool, entry);
    document.updatedAt = timestamp;
    state.dirty = true;

    this.prune(document);
  }

  private prune(document: ToolMemoryDocument): void {
    const byScope = new Map<string, ToolMemoryEntry[]>();
    for (const entry of document.entries) {
      const list = byScope.get(entry.scope) ?? [];
      list.push(entry);
      byScope.set(entry.scope, list);
    }

    const kept: ToolMemoryEntry[] = [];
    for (const list of byScope.values()) {
      list.sort(
        (left, right) =>
          Date.parse(right.lastUsedAt) - Date.parse(left.lastUsedAt)
      );
      kept.push(...list.slice(0, MAX_ENTRIES_PER_SCOPE));
    }
    kept.sort(
      (left, right) =>
        Date.parse(right.lastUsedAt) - Date.parse(left.lastUsedAt)
    );
    document.entries = kept.slice(0, MAX_ENTRIES_PER_TOOL);
  }

  private scoreEntry(
    entry: ToolMemoryEntry,
    tokens: Set<string>,
    lowerText: string,
    tool: string,
    nowMs: number
  ): number {
    let score = entry.confidence * 0.3 + (entry.outcome.success ? 0.1 : 0);
    const lastUsedAt = Date.parse(entry.lastUsedAt);
    if (Number.isFinite(lastUsedAt)) {
      const ageDays = Math.max(0, (nowMs - lastUsedAt) / 86_400_000);
      score += Math.max(0, 0.1 - ageDays / 3650);
    }
    if (lowerText.includes(tool.toLowerCase())) score += 0.3;

    const scopeParts = entry.scope.toLowerCase().split(/[.\s:_-]+/);
    for (const part of scopeParts) {
      if (part.length >= 2 && tokens.has(part)) score += 0.05;
    }
    let tagMatches = 0;
    for (const tag of entry.contextTags) {
      if (tokens.has(tag.toLowerCase())) tagMatches += 1;
    }
    return score + Math.min(0.3, tagMatches * 0.1);
  }

  private async flushDirty(): Promise<void> {
    for (const state of [...this.documents.values()]) {
      if (!state.dirty) continue;
      try {
        this.prune(state.document);
        state.document.updatedAt = this.isoNow();
        await this.writeDocument(state);
        state.dirty = false;
      } catch (error) {
        this.trace("memory/error", {
          phase: "write",
          tool: state.document.tool,
          message: errorMessage(error)
        });
      }
    }
  }

  private async writeDocument(state: LoadedDocument): Promise<void> {
    const file = path.join(
      this.toolsDirectory,
      `${state.document.tool}.dsh`
    );
    const temporary = `${file}.tmp-${randomUUID()}`;
    const content = `${JSON.stringify(state.document, null, 2)}\n`;

    await mkdir(this.toolsDirectory, { recursive: true, mode: 0o700 });
    try {
      const handle = await open(temporary, "w", 0o600);
      try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, file);
      await chmod(file, 0o600).catch(() => undefined);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private isoNow(): string {
    return this.now().toISOString();
  }

  private addDays(days: number): string {
    return new Date(this.now().getTime() + days * 86_400_000).toISOString();
  }

  private trace(type: string, data?: Record<string, unknown>): void {
    try {
      this.onTrace?.(type, data);
    } catch {
      // Trace must never break memory or the agent.
    }
  }
}

function envEnabled(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(
    value.trim().toLowerCase()
  );
}

function defaultStateDirectory(): string {
  const configured = process.env.HAJIMI_AGENT_STATE_DIR?.trim();
  return configured ? path.resolve(configured) : DEFAULT_STATE_DIRECTORY;
}

export function createToolExperienceMemoryPlugin(
  options: ToolExperienceMemoryOptions = {}
): AgentPlugin {
  const enabled =
    options.enabled ?? envEnabled(process.env.HAJIMI_AGENT_MEMORY, true);
  const hintsEnabled =
    options.hintsEnabled ??
    envEnabled(process.env.HAJIMI_AGENT_MEMORY_HINTS, false);
  const stateDirectory = options.stateDirectory ?? defaultStateDirectory();
  const now = options.now ?? (() => new Date());
  const onTrace = options.onTrace;
  let store: ToolMemoryStore | undefined;
  let sessionId = "unknown-session";
  let lastHintedTurnId = "";

  const trace: ToolMemoryTraceHandler = (type, data) => {
    try {
      onTrace?.(type, data);
    } catch {
      // Trace must never break memory or the agent.
    }
  };
  const safely = async <T>(
    phase: string,
    operation: () => T | Promise<T>
  ): Promise<T | undefined> => {
    try {
      return await operation();
    } catch (error) {
      trace("memory/error", { phase, message: errorMessage(error) });
      return undefined;
    }
  };

  return {
    name: "tool-experience-memory",
    async setup(context): Promise<void> {
      if (!enabled) {
        trace("memory/load", { enabled: false });
        return;
      }

      await safely("setup", async () => {
        if (store) await store.flush();
        const next = new ToolMemoryStore({
          stateDirectory,
          now,
          onTrace: trace
        });
        await next.load();
        store = next;
        sessionId = context.session.id;
      });

      if (!store) return;

      context.on("before-step", (payload) =>
        safely("before-step", () => {
          const current = store;
          if (!current || payload.step !== 1) return undefined;
          const turnKey = payload.turnId || "unknown-turn";
          if (lastHintedTurnId === turnKey) return undefined;
          lastHintedTurnId = turnKey;
          const text =
            [...payload.messages]
              .reverse()
              .find((message: ChatMessage) => message.role === "user")
              ?.content.trim() ?? "";
          if (!text) return undefined;
          const hits = current.retrieve(text, MAX_HINTS_PER_TURN);
          trace("memory/retrieve", {
            hits: hits.length,
            tools: [...new Set(hits.map((hit) => hit.tool))].sort()
          });
          if (!hintsEnabled) return undefined;
          const selected = hits
            .filter(
              (hit) =>
                hit.observations >= MIN_HINT_OBSERVATIONS &&
                hit.confidence >= MIN_HINT_CONFIDENCE &&
                sanitizeLesson(hit.lesson).length > 0
            )
            .slice(0, MAX_HINTS_PER_TURN);
          const systemAppend = buildHintText(selected);
          if (!systemAppend) return undefined;
          trace("memory/hint", {
            hints: selected.length,
            tools: [...new Set(selected.map((hit) => hit.tool))].sort(),
            maxConfidence: Math.max(...selected.map((hit) => hit.confidence)),
            chars: systemAppend.length
          });
          return { systemAppend };
        })
      );

      context.on("after-tool", (payload) =>
        safely("after-tool", () => {
          const current = store;
          if (!current) return;
          if (!TOOL_NAME_PATTERN.test(payload.call.name)) {
            trace("memory/error", {
              phase: "after-tool",
              tool: payload.call.name
            });
            return;
          }
          const observation = extractObservation(
            payload.call,
            payload.result,
            current.fingerprint(payload.call.arguments ?? {}),
            {
              sessionId,
              turnId: payload.turnId ?? "unknown-turn",
              toolCallId: payload.result.callId,
              step: payload.step ?? 0
            }
          );
          current.recordPending(
            payload.turnId ?? "unknown-turn",
            observation
          );
          trace("memory/update", {
            tool: payload.call.name,
            status: "pending",
            success: observation.success
          });
        })
      );

      context.on("after-turn", () =>
        safely("after-turn", async () => {
          const current = store;
          if (!current) return;
          const count = current.finalizeAllPending();
          if (count === 0) return;
          await current.flush();
          trace("memory/write", { entries: count });
        })
      );
    },
    async dispose(): Promise<void> {
      const current = store;
      store = undefined;
      if (!current) return;
      await safely("dispose", () => current.flush());
    }
  };
}

export default createToolExperienceMemoryPlugin;
