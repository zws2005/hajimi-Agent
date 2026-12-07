import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { buildLesson } from "./extract";
import { retrieveHits } from "./retrieve";
import {
  LEGACY_TOOL_MEMORY_KIND,
  TOOL_MEMORY_KIND,
  TOOL_MEMORY_SCHEMA_VERSION,
  TOOL_NAME_PATTERN
} from "./types";
import type {
  LoadedDocument,
  Observation,
  ObservationAttribution,
  StoreOptions,
  ToolMemoryDocument,
  ToolMemoryEntry,
  ToolMemoryHit,
  ToolMemoryMetrics,
  ToolMemoryProvenance,
  ToolMemoryToolSummary,
  ToolMemoryTraceHandler
} from "./types";
import {
  asFiniteNumber,
  clamp,
  errorMessage,
  isNotFoundError,
  isRecord,
  uniqueStrings
} from "./utils";

const MAX_ENTRIES_PER_TOOL = 200;
const MAX_ENTRIES_PER_SCOPE = 50;
const MAX_FAILURES_PER_SCOPE = 10;
const MAX_CONTEXT_TAGS = 12;
const MAX_PENDING_PER_TURN = 100;
const MAX_FILE_BYTES = 1_048_576;
const MIN_RETAINED_CONFIDENCE = 0.5;
const DEFAULT_FAILURE_TTL_DAYS = 60;
const DEFAULT_CONFIDENCE_ALPHA = 0.3;
const SEARCH_CONFIDENCE_ALPHA = 0.25;
const ENVIRONMENT_CONFIDENCE_ALPHA = 0.15;
const FINGERPRINT_INPUT_LIMIT = 20_000;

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

function normalizeMetrics(value: unknown): {
  metrics: ToolMemoryMetrics;
  changed: boolean;
} {
  if (!isRecord(value)) return { metrics: {}, changed: true };
  const metrics: ToolMemoryMetrics = {};
  let changed = false;
  for (const [key, metric] of Object.entries(value)) {
    if (
      typeof metric === "number" ||
      typeof metric === "boolean" ||
      typeof metric === "string"
    ) {
      metrics[key] = metric;
    } else {
      changed = true;
    }
  }
  return { metrics, changed };
}

interface NormalizedEntry {
  entry: ToolMemoryEntry;
  changed: boolean;
}

/**
 * Loads v1 documents tolerantly. Entries with an unknown status are dropped;
 * entries missing newer optional fields are upgraded with neutral defaults.
 */
function normalizeEntry(
  value: unknown,
  fallbackTimestamp: string
): NormalizedEntry | undefined {
  if (!isRecord(value) || !isRecord(value.outcome)) return undefined;
  const rawOutcome = value.outcome;
  if (typeof rawOutcome.success !== "boolean") return undefined;
  if (
    value.status === "pending" ||
    (value.status !== undefined && value.status !== "final")
  ) {
    return undefined;
  }

  let changed = value.status !== "final";
  const id =
    typeof value.id === "string" && value.id.length > 0
      ? value.id
      : `exp_${randomUUID()}`;
  if (id !== value.id) changed = true;
  const scope =
    typeof value.scope === "string" && value.scope.length > 0
      ? value.scope
      : "unknown";
  if (scope !== value.scope) changed = true;
  const argsFingerprint =
    typeof value.argsFingerprint === "string" && value.argsFingerprint.length > 0
      ? value.argsFingerprint
      : "hmac-sha256:unknown";
  if (argsFingerprint !== value.argsFingerprint) changed = true;

  const rawTags = value.contextTags;
  const contextTags =
    Array.isArray(rawTags) && rawTags.every((tag) => typeof tag === "string")
      ? rawTags.slice(0, MAX_CONTEXT_TAGS)
      : [];
  if (
    !Array.isArray(rawTags) ||
    !rawTags.every((tag) => typeof tag === "string") ||
    contextTags.length !== rawTags.length
  ) {
    changed = true;
  }

  const duration = asFiniteNumber(rawOutcome.durationMs);
  const durationMs = duration === undefined ? 0 : Math.max(0, duration);
  if (duration !== rawOutcome.durationMs) changed = true;
  const normalizedMetrics = normalizeMetrics(rawOutcome.metrics);
  const metrics = normalizedMetrics.metrics;
  if (normalizedMetrics.changed) changed = true;

  const confidence = asFiniteNumber(value.confidence);
  const normalizedConfidence =
    confidence === undefined
      ? rawOutcome.success
        ? 0.45
        : 0.4
      : clamp(confidence, 0, 1);
  if (confidence === undefined || normalizedConfidence !== confidence) {
    changed = true;
  }

  const observations = asFiniteNumber(value.observations);
  const normalizedObservations =
    observations === undefined ? 1 : Math.max(0, Math.floor(observations));
  if (
    observations === undefined ||
    normalizedObservations !== observations
  ) {
    changed = true;
  }

  const createdAt =
    typeof value.createdAt === "string" ? value.createdAt : fallbackTimestamp;
  if (createdAt !== value.createdAt) changed = true;
  const lastUsedAt =
    typeof value.lastUsedAt === "string" ? value.lastUsedAt : fallbackTimestamp;
  if (lastUsedAt !== value.lastUsedAt) changed = true;
  const expiresAt =
    typeof value.expiresAt === "string" && value.expiresAt.length > 0
      ? value.expiresAt
      : undefined;
  if (expiresAt !== value.expiresAt) changed = true;

  const lesson = typeof value.lesson === "string" ? value.lesson : "";
  if (lesson !== value.lesson) changed = true;
  if (value.lessonSource !== "template") changed = true;

  const rawProvenance = value.provenance;
  const sessionId =
    isRecord(rawProvenance) && typeof rawProvenance.sessionId === "string"
      ? rawProvenance.sessionId
      : undefined;
  const turnId =
    isRecord(rawProvenance) && typeof rawProvenance.turnId === "string"
      ? rawProvenance.turnId
      : undefined;
  const toolCallId =
    isRecord(rawProvenance) && typeof rawProvenance.toolCallId === "string"
      ? rawProvenance.toolCallId
      : undefined;
  const provenanceValid =
    isRecord(rawProvenance) &&
    sessionId !== undefined &&
    turnId !== undefined &&
    toolCallId !== undefined;
  const provenance: ToolMemoryProvenance = provenanceValid
    ? {
        ...(rawProvenance as Record<string, unknown>),
        sessionId,
        turnId,
        toolCallId
      }
    : { sessionId: "migrated", turnId: "migrated", toolCallId: id };
  if (!provenanceValid) changed = true;

  return {
    changed,
    entry: {
      ...value,
      id,
      scope,
      argsFingerprint,
      contextTags,
      status: "final",
      outcome: {
        success: rawOutcome.success,
        durationMs,
        metrics
      },
      lesson,
      lessonSource: "template",
      confidence: normalizedConfidence,
      observations: normalizedObservations,
      createdAt,
      lastUsedAt,
      ...(expiresAt ? { expiresAt } : {}),
      provenance
    }
  };
}

function confidenceAlphaFor(scope: string): number {
  if (scope.startsWith("crawl_url.")) return ENVIRONMENT_CONFIDENCE_ALPHA;
  if (scope.startsWith("web_search.") || scope.startsWith("web_fetch.")) {
    return SEARCH_CONFIDENCE_ALPHA;
  }
  return DEFAULT_CONFIDENCE_ALPHA;
}

function compareRecent(left: ToolMemoryEntry, right: ToolMemoryEntry): number {
  return Date.parse(right.lastUsedAt) - Date.parse(left.lastUsedAt);
}

export class ToolMemoryStore {
  private readonly stateDirectory: string;
  private readonly memoryDirectory: string;
  private readonly toolsDirectory: string;
  private readonly saltFile: string;
  private readonly now: () => Date;
  private readonly onTrace?: ToolMemoryTraceHandler;
  private readonly readOnly: boolean;
  private readonly failureTtlDays: number;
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
    this.readOnly = options.readOnly ?? false;
    this.failureTtlDays = Math.max(
      1,
      Math.round(options.failureTtlDays ?? DEFAULT_FAILURE_TTL_DAYS)
    );
  }

  async load(): Promise<void> {
    if (!this.readOnly) {
      try {
        await this.ensureDirectories();
        this.salt = await this.loadSalt();
      } catch (error) {
        this.trace("memory/error", {
          phase: "load",
          message: errorMessage(error)
        });
      }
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
    if (this.readOnly) return;
    const key = turnId || "unknown";
    const list = this.pending.get(key) ?? [];
    if (list.length >= MAX_PENDING_PER_TURN) return;
    list.push(observation);
    this.pending.set(key, list);
  }

  finalizeTurn(turnId?: string): number {
    if (this.readOnly) return 0;
    let count = 0;
    const keys = turnId === undefined ? [...this.pending.keys()] : [turnId];
    for (const key of keys) {
      const list = this.pending.get(key);
      if (!list) continue;
      const attributions = this.attributeObservations(list);
      for (let index = 0; index < list.length; index += 1) {
        const observation = list[index]!;
        try {
          this.applyObservation(observation, attributions[index]!);
          count += 1;
        } catch (error) {
          this.trace("memory/error", {
            phase: "finalize",
            tool: observation.tool,
            message: errorMessage(error)
          });
        }
      }
      this.pending.delete(key);
    }
    return count;
  }

  finalizeAllPending(): number {
    return this.finalizeTurn();
  }

  retrieve(text: string, maxPerTool = 3): ToolMemoryHit[] {
    return retrieveHits(
      this.documents,
      text,
      maxPerTool,
      this.now().getTime()
    );
  }

  /** Snapshot for local inspection; never writes or compacts. */
  snapshot(): ToolMemoryToolSummary[] {
    return [...this.documents.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([tool, state]) => ({
        tool,
        createdAt: state.document.createdAt,
        updatedAt: state.document.updatedAt,
        entries: state.document.entries.map((entry) => ({ ...entry }))
      }));
  }

  get directory(): string {
    return this.toolsDirectory;
  }

  flush(): Promise<void> {
    if (this.readOnly) return Promise.resolve();
    const run = this.writeChain.then(() => this.flushDirty());
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  /**
   * A successful result that is superseded by a later identical call in the
   * same turn was likely not used; keep it neutral instead of rewarding it.
   */
  private attributeObservations(
    observations: readonly Observation[]
  ): ObservationAttribution[] {
    const lastIndex = new Map<string, number>();
    observations.forEach((observation, index) => {
      lastIndex.set(this.observationKey(observation), index);
    });
    return observations.map((observation, index) => {
      if (!observation.success) return "negative";
      return lastIndex.get(this.observationKey(observation)) === index
        ? "positive"
        : "neutral";
    });
  }

  private observationKey(observation: Observation): string {
    return `${observation.scope}\u0000${observation.argsFingerprint}`;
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
        if (parsed.kind !== TOOL_MEMORY_KIND && !legacyKind) {
          throw new Error("unsupported kind");
        }
        if (
          parsed.schemaVersion !== undefined &&
          parsed.schemaVersion !== TOOL_MEMORY_SCHEMA_VERSION
        ) {
          throw new Error("unsupported schema version");
        }
        if (parsed.tool !== tool || !Array.isArray(parsed.entries)) {
          throw new Error("unsupported schema");
        }

        const fallback =
          typeof parsed.createdAt === "string"
            ? parsed.createdAt
            : this.isoNow();
        let migrated =
          legacyKind ||
          parsed.schemaVersion !== TOOL_MEMORY_SCHEMA_VERSION ||
          typeof parsed.createdAt !== "string" ||
          typeof parsed.updatedAt !== "string";
        const entries: ToolMemoryEntry[] = [];
        for (const raw of parsed.entries) {
          const normalized = normalizeEntry(raw, fallback);
          if (!normalized) {
            migrated = true;
            continue;
          }
          entries.push(normalized.entry);
          if (normalized.changed) migrated = true;
        }

        const document: ToolMemoryDocument = {
          ...parsed,
          kind: TOOL_MEMORY_KIND,
          schemaVersion: TOOL_MEMORY_SCHEMA_VERSION,
          tool,
          createdAt:
            typeof parsed.createdAt === "string"
              ? parsed.createdAt
              : fallback,
          updatedAt:
            typeof parsed.updatedAt === "string"
              ? parsed.updatedAt
              : fallback,
          entries
        };
        this.documents.set(tool, {
          document,
          dirty: migrated && !this.readOnly,
          migrated
        });
        if (migrated) {
          this.trace("memory/migrate", { tool, entries: entries.length });
        }
      } catch (error) {
        if (!this.readOnly) {
          await rename(file, `${file}.corrupt-${Date.now()}`).catch(
            () => undefined
          );
        }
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

  private applyObservation(
    observation: Observation,
    attribution: ObservationAttribution
  ): void {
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
    const previousSuccessCount =
      asFiniteNumber(entry.outcome.metrics.successCount) ??
      previousRate * previousObservations;
    const successCount =
      previousSuccessCount + (observation.success ? 1 : 0);
    const successRate = successCount / observations;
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
        avgDurationMs: averageDuration,
        successCount,
        failureCount: observations - successCount
      }
    };
    entry.status = "final";
    entry.observations = observations;
    if (attribution !== "neutral") {
      const alpha = confidenceAlphaFor(observation.scope);
      const observed = attribution === "positive" ? 1 : 0;
      entry.confidence = clamp(
        alpha * observed + (1 - alpha) * entry.confidence,
        0,
        1
      );
    }
    entry.contextTags = uniqueStrings([
      ...entry.contextTags,
      ...observation.contextTags
    ]).slice(0, MAX_CONTEXT_TAGS);
    entry.lastUsedAt = timestamp;
    entry.expiresAt = this.addDays(
      this.ttlDaysFor(observation.scope, observation.success)
    );
    entry.provenance = observation.provenance;
    entry.lesson = buildLesson(observation.tool, entry);
    document.updatedAt = timestamp;
    state.dirty = true;

    if (this.compact(document).changed) state.compacted = true;
  }

  private ttlDaysFor(scope: string, success: boolean): number {
    if (scope.startsWith("web_search.news.")) return 30;
    return success ? 90 : this.failureTtlDays;
  }

  private isExpired(entry: ToolMemoryEntry, nowMs: number): boolean {
    if (!entry.expiresAt) return false;
    const expiresAt = Date.parse(entry.expiresAt);
    return Number.isFinite(expiresAt) && expiresAt <= nowMs;
  }

  private compact(document: ToolMemoryDocument): { changed: boolean } {
    const before = document.entries.length;
    const nowMs = this.now().getTime();
    let changed = false;

    const retained = document.entries.filter((entry) => {
      if (
        this.isExpired(entry, nowMs) &&
        entry.confidence < MIN_RETAINED_CONFIDENCE
      ) {
        changed = true;
        return false;
      }
      return true;
    });

    const byKey = new Map<string, ToolMemoryEntry>();
    for (const entry of retained) {
      const key = `${entry.scope}\u0000${entry.argsFingerprint}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, entry);
      } else {
        byKey.set(key, this.mergeEntries(document.tool, existing, entry));
        changed = true;
      }
    }

    const byScope = new Map<string, ToolMemoryEntry[]>();
    for (const entry of byKey.values()) {
      const list = byScope.get(entry.scope) ?? [];
      list.push(entry);
      byScope.set(entry.scope, list);
    }

    const kept: ToolMemoryEntry[] = [];
    for (const list of byScope.values()) {
      list.sort(compareRecent);
      const chosen = new Set<ToolMemoryEntry>();
      for (const entry of list) {
        if (
          chosen.size >= MAX_FAILURES_PER_SCOPE ||
          entry.outcome.success ||
          entry.confidence < MIN_RETAINED_CONFIDENCE
        ) {
          continue;
        }
        chosen.add(entry);
      }
      for (const entry of list) {
        if (chosen.size >= MAX_ENTRIES_PER_SCOPE) break;
        chosen.add(entry);
      }
      if (chosen.size < list.length) changed = true;
      kept.push(...chosen);
    }

    kept.sort(compareRecent);
    if (kept.length > MAX_ENTRIES_PER_TOOL) changed = true;
    document.entries = kept.slice(0, MAX_ENTRIES_PER_TOOL);
    if (changed) {
      this.trace("memory/compact", {
        tool: document.tool,
        before,
        after: document.entries.length
      });
    }
    return { changed };
  }

  private mergeEntries(
    tool: string,
    left: ToolMemoryEntry,
    right: ToolMemoryEntry
  ): ToolMemoryEntry {
    const newer =
      Date.parse(left.lastUsedAt) >= Date.parse(right.lastUsedAt)
        ? left
        : right;
    const older = newer === left ? right : left;
    const observations = left.observations + right.observations;
    const leftRate =
      asFiniteNumber(left.outcome.metrics.successRate) ??
      (left.outcome.success ? 1 : 0);
    const rightRate =
      asFiniteNumber(right.outcome.metrics.successRate) ??
      (right.outcome.success ? 1 : 0);
    const leftSuccessCount =
      asFiniteNumber(left.outcome.metrics.successCount) ??
      leftRate * left.observations;
    const rightSuccessCount =
      asFiniteNumber(right.outcome.metrics.successCount) ??
      rightRate * right.observations;
    const successCount = leftSuccessCount + rightSuccessCount;
    const leftAverage =
      asFiniteNumber(left.outcome.metrics.avgDurationMs) ??
      left.outcome.durationMs;
    const rightAverage =
      asFiniteNumber(right.outcome.metrics.avgDurationMs) ??
      right.outcome.durationMs;
    const confidence =
      observations > 0
        ? (left.confidence * left.observations +
            right.confidence * right.observations) /
          observations
        : Math.max(left.confidence, right.confidence);
    const createdAt =
      Date.parse(left.createdAt) <= Date.parse(right.createdAt)
        ? left.createdAt
        : right.createdAt;
    const expiresAt = newer.expiresAt ?? older.expiresAt;

    const entry: ToolMemoryEntry = {
      ...older,
      ...newer,
      id: newer.id,
      scope: newer.scope,
      argsFingerprint: newer.argsFingerprint,
      contextTags: uniqueStrings([
        ...left.contextTags,
        ...right.contextTags
      ]).slice(0, MAX_CONTEXT_TAGS),
      status: "final",
      outcome: {
        success: newer.outcome.success,
        durationMs: newer.outcome.durationMs,
        metrics: {
          ...older.outcome.metrics,
          ...newer.outcome.metrics,
          successRate: observations > 0 ? successCount / observations : 0,
          avgDurationMs:
            observations > 0
              ? (leftAverage * left.observations +
                  rightAverage * right.observations) /
                observations
              : newer.outcome.durationMs,
          successCount,
          failureCount: observations - successCount
        }
      },
      confidence: clamp(confidence, 0, 1),
      observations,
      createdAt,
      lastUsedAt: newer.lastUsedAt,
      ...(expiresAt ? { expiresAt } : {}),
      provenance: newer.provenance
    };
    entry.lesson = buildLesson(tool, entry);
    return entry;
  }

  private enforceFileSize(document: ToolMemoryDocument): boolean {
    let changed = false;
    let bytes = Buffer.byteLength(JSON.stringify(document, null, 2), "utf8");
    while (bytes > MAX_FILE_BYTES && document.entries.length > 0) {
      document.entries.sort(compareRecent);
      const removed = Math.min(10, document.entries.length);
      document.entries.splice(document.entries.length - removed, removed);
      changed = true;
      bytes = Buffer.byteLength(JSON.stringify(document, null, 2), "utf8");
    }
    if (changed) {
      this.trace("memory/compact", {
        tool: document.tool,
        reason: "size",
        after: document.entries.length
      });
    }
    return changed;
  }

  private async flushDirty(): Promise<void> {
    for (const state of [...this.documents.values()]) {
      if (!state.dirty) continue;
      try {
        if (this.compact(state.document).changed) state.compacted = true;
        if (this.enforceFileSize(state.document)) state.compacted = true;
        state.document.updatedAt = this.isoNow();
        await this.writeDocument(state);
        state.dirty = false;
        state.compacted = false;
        state.migrated = false;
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
    if (state.compacted || state.migrated) {
      try {
        await copyFile(file, `${file}.bak`);
        await chmod(`${file}.bak`, 0o600).catch(() => undefined);
      } catch (error) {
        if (!isNotFoundError(error)) {
          this.trace("memory/error", {
            phase: "backup",
            tool: state.document.tool,
            message: errorMessage(error)
          });
        }
      }
    }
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