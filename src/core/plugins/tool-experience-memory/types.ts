export const TOOL_MEMORY_KIND = "hajimi-agent.tool-memory";
export const LEGACY_TOOL_MEMORY_KIND = "zws-agent.tool-memory";
export const TOOL_MEMORY_SCHEMA_VERSION = 1;
export const TOOL_NAME_PATTERN = /^[a-z0-9_-]{1,64}$/;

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

export interface ToolMemoryToolSummary {
  tool: string;
  createdAt: string;
  updatedAt: string;
  entries: ToolMemoryEntry[];
}

export interface ToolMemorySnapshot {
  directory: string;
  tools: ToolMemoryToolSummary[];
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
  /** Load experiences without updating or writing them. Off by default. */
  readOnly?: boolean;
  /** Retention period for failed experiences; defaults to 60 days. */
  failureTtlDays?: number;
  now?: () => Date;
  onTrace?: ToolMemoryTraceHandler;
}

export interface Observation {
  tool: string;
  scope: string;
  argsFingerprint: string;
  contextTags: string[];
  success: boolean;
  durationMs: number;
  metrics: ToolMemoryMetrics;
  provenance: ToolMemoryProvenance;
}

export interface LoadedDocument {
  document: ToolMemoryDocument;
  dirty: boolean;
  /** Existing file should be backed up before the next write. */
  migrated?: boolean;
  compacted?: boolean;
}

export interface StoreOptions {
  stateDirectory: string;
  now: () => Date;
  onTrace?: ToolMemoryTraceHandler;
  readOnly?: boolean;
  failureTtlDays?: number;
}

export type ObservationAttribution = "positive" | "negative" | "neutral";
