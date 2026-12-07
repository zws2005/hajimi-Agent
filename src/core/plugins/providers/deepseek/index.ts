import type {
  ToolMemoryAdvice,
  ToolRegistry,
  ToolExecutionResult
} from "../../../agent";
import type { ChatMessage, ToolCall } from "../../../llm";
import type { SessionLog } from "../../../session";

export interface AgentHookMap {
  "before-step": {
    step: number;
    turnId: string;
    messages: readonly ChatMessage[];
  };
  "before-tool": {
    call: ToolCall;
    turnId: string;
    step: number;
    messages: readonly ChatMessage[];
  };
  "after-tool": {
    call: ToolCall;
    result: ToolExecutionResult;
    turnId?: string;
    step?: number;
  };
  "after-turn": {
    output: string;
    steps: number;
    turnId?: string;
  };
}

export type AgentHookName = keyof AgentHookMap;

/** Optional hook output consumed by the AgentLoop. */
export interface AgentHookResult {
  /** Text appended to the system prompt before the next model call. */
  systemAppend?: string;
  /** Read-only advice attached to `ToolContext` for the upcoming tool call. */
  memoryAdvice?: ToolMemoryAdvice;
}

export type AgentHook<K extends AgentHookName> = (
  payload: AgentHookMap[K]
) => void | AgentHookResult | Promise<void | AgentHookResult>;

export interface PluginContext {
  readonly session: SessionLog;
  readonly tools: ToolRegistry;
  on<K extends AgentHookName>(name: K, handler: AgentHook<K>): () => void;
}

export interface AgentPlugin {
  readonly name: string;
  setup(context: PluginContext): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

export { PluginRegistry } from "./adapter";
