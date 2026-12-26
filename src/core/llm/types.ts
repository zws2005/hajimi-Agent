export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: MessageRole;
  content: string;
  /** Image URLs or data URIs attached to a user message. */
  images?: readonly string[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolError?: boolean;
  name?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmRequest {
  messages: readonly ChatMessage[];
  tools: readonly ToolSchema[];
  signal: AbortSignal;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** Token usage summed over every model call in one agent turn. */
export interface TurnTokenUsage extends TokenUsage {
  calls: number;
}

export interface LlmResponse {
  content: string;
  reasoningContent?: string;
  toolCalls: readonly ToolCall[];
  usage?: TokenUsage;
}

export interface LlmProvider {
  readonly name: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}
