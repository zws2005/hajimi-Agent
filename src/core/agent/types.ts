import type { ToolSchema } from "../llm/types";

export interface ToolExecutionResult {
  callId: string;
  name: string;
  content: string;
  isError: boolean;
  durationMs: number;
}

export interface ToolMemoryAdvice {
  tool: string;
  scope: string;
  preferredBackend?: string;
  avoidBackend?: string;
  adjustedOptions?: {
    maxResults?: number;
    retries?: number;
    pages?: number;
  };
  confidence: number;
  reason: string;
}

export interface ToolContext {
  sessionId: string;
  signal: AbortSignal;
  /** Read-only advice; tools decide whether to use it. */
  memoryAdvice?: ToolMemoryAdvice;
}

export interface ToolDefinition extends ToolSchema {
  maxResultChars?: number;
  execute(
    args: Record<string, unknown>,
    context: ToolContext
  ): Promise<unknown> | unknown;
}
