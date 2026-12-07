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
  StoreOptions,
  ToolMemoryDocument,
  ToolMemoryEntry,
  ToolMemoryHit,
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
const MAX_CONTEXT_TAGS = 12;
const MAX_PENDING_PER_TURN = 100;
const CONFIDENCE_ALPHA = 0.3;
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

function ttlDaysFor(scope: string, success: boolean): number {
  if (scope.startsWith("web_search.news.")) return 30;
  return success ? 90 : 60;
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
    return retrieveHits(
      this.documents,
      text,
      maxPerTool,
      this.now().getTime()
    );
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