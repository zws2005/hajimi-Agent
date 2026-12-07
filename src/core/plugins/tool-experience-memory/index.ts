import path from "node:path";
import type { ChatMessage } from "../../llm/types";
import type { AgentPlugin } from "../providers/deepseek";
import { extractObservation } from "./extract";
import { renderHints, buildMemoryAdvice } from "./retrieve";
import { ToolMemoryStore } from "./store";
import {
  TOOL_NAME_PATTERN,
  type ToolExperienceMemoryOptions,
  type ToolMemorySnapshot,
  type ToolMemoryTraceHandler
} from "./types";
import { errorMessage } from "./utils";

export {
  LEGACY_TOOL_MEMORY_KIND,
  TOOL_MEMORY_KIND,
  TOOL_MEMORY_SCHEMA_VERSION
} from "./types";
export type {
  ToolExperienceMemoryOptions,
  ToolMemoryDocument,
  ToolMemoryEntry,
  ToolMemoryHit,
  ToolMemoryMetricValue,
  ToolMemoryMetrics,
  ToolMemoryOutcome,
  ToolMemoryProvenance,
  ToolMemorySnapshot,
  ToolMemoryToolSummary,
  ToolMemoryTraceHandler
} from "./types";
export { ToolMemoryStore } from "./store";
export { sanitizeLesson } from "./extract";

const DEFAULT_STATE_DIRECTORY = path.resolve(
  __dirname,
  "../../../../..",
  "data"
);
const MAX_HINTS_PER_TURN = 3;

function envEnabled(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(
    value.trim().toLowerCase()
  );
}

export function defaultToolMemoryStateDirectory(): string {
  const configured = process.env.HAJIMI_AGENT_STATE_DIR?.trim();
  return configured ? path.resolve(configured) : DEFAULT_STATE_DIRECTORY;
}

export async function readToolMemorySnapshot(
  options: {
    stateDirectory?: string;
    now?: () => Date;
    onTrace?: ToolMemoryTraceHandler;
  } = {}
): Promise<ToolMemorySnapshot> {
  const store = new ToolMemoryStore({
    stateDirectory:
      options.stateDirectory ?? defaultToolMemoryStateDirectory(),
    now: options.now ?? (() => new Date()),
    readOnly: true,
    onTrace: options.onTrace
  });
  await store.load();
  return { directory: store.directory, tools: store.snapshot() };
}

function latestUserText(messages: readonly ChatMessage[]): string {
  return (
    [...messages]
      .reverse()
      .find((message) => message.role === "user")
      ?.content.trim() ?? ""
  );
}

export function createToolExperienceMemoryPlugin(
  options: ToolExperienceMemoryOptions = {}
): AgentPlugin {
  const enabled =
    options.enabled ?? envEnabled(process.env.HAJIMI_AGENT_MEMORY, true);
  const hintsEnabled =
    options.hintsEnabled ??
    envEnabled(process.env.HAJIMI_AGENT_MEMORY_HINTS, false);
  const readOnly =
    options.readOnly ??
    envEnabled(process.env.HAJIMI_AGENT_MEMORY_READONLY, false);
  const stateDirectory =
    options.stateDirectory ?? defaultToolMemoryStateDirectory();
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
          onTrace: trace,
          readOnly,
          failureTtlDays: options.failureTtlDays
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
          const text = latestUserText(payload.messages);
          if (!text) return undefined;
          const hits = current.retrieve(text, MAX_HINTS_PER_TURN);
          trace("memory/retrieve", {
            hits: hits.length,
            tools: [...new Set(hits.map((hit) => hit.tool))].sort()
          });
          if (!hintsEnabled) return undefined;
          const { selected, text: systemAppend } = renderHints(hits);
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

      context.on("before-tool", (payload) =>
        safely("before-tool", () => {
          const current = store;
          if (!current) return undefined;
          if (!TOOL_NAME_PATTERN.test(payload.call.name)) return undefined;
          const text = latestUserText(payload.messages);
          if (!text) return undefined;
          const hits = current.retrieve(text, MAX_HINTS_PER_TURN);
          const memoryAdvice = buildMemoryAdvice(hits, payload.call.name);
          if (!memoryAdvice) return undefined;
          trace("memory/advice", {
            tool: memoryAdvice.tool,
            scope: memoryAdvice.scope,
            confidence: memoryAdvice.confidence
          });
          return { memoryAdvice };
        })
      );

      context.on("after-tool", (payload) =>
        safely("after-tool", () => {
          if (readOnly) return;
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

      context.on("after-turn", (payload) =>
        safely("after-turn", async () => {
          if (readOnly) return;
          const current = store;
          if (!current) return;
          const count = current.finalizeTurn(payload.turnId);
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