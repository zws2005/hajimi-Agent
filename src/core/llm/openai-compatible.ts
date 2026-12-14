import type {
  ChatMessage,
  LlmProvider,
  LlmRequest,
  LlmResponse,
  TokenUsage,
  ToolCall
} from "./types";

export interface RetryInfo {
  /** Upcoming attempt number, 2-based for the first retry. */
  attempt: number;
  maxAttempts: number;
  status?: number;
  reason: string;
}

export interface OpenAiCompatibleOptions {
  name: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens?: number;
  maxAttempts?: number;
  attemptTimeoutMs?: number;
  retryDelayMs?: number;
  onRetry?: (info: RetryInfo) => void;
}

interface ApiToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface ApiMessage {
  content?: string | null;
  tool_calls?: ApiToolCall[];
}

interface ApiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface ApiResponse {
  choices?: Array<{ message?: ApiMessage }>;
  usage?: ApiUsage;
  error?: { message?: string };
}

function parseUsage(raw: ApiUsage | undefined): TokenUsage | undefined {
  if (!raw) return undefined;
  const promptTokens = raw.prompt_tokens ?? 0;
  const completionTokens = raw.completion_tokens ?? 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens: raw.total_tokens ?? promptTokens + completionTokens
  };
}

function parseArguments(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { value };
  } catch {
    return { raw };
  }
}

function toApiMessage(message: ChatMessage): Record<string, unknown> {
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    return {
      role: "assistant",
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) }
      }))
    };
  }
  if (message.images?.length) {
    const content: Record<string, unknown>[] = [];
    if (message.content) content.push({ type: "text", text: message.content });
    for (const url of message.images) {
      content.push({ type: "image_url", image_url: { url } });
    }
    return { role: message.role, content };
  }
  return { role: message.role, content: message.content };
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 ||
    status === 503 || status === 504;
}

function abortReason(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback);
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal, "Aborted"));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(abortReason(signal, "Aborted"));
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Fetch and read the whole body under one timeout, linked to the caller's signal. */
async function requestWithTimeout(
  url: string,
  init: RequestInit,
  parent: AbortSignal,
  timeoutMs: number
): Promise<{ status: number; ok: boolean; raw: string }> {
  if (parent.aborted) throw abortReason(parent, "Aborted");
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error(`request timed out after ${timeoutMs} ms`));
  }, timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const raw = await response.text();
    return { status: response.status, ok: response.ok, raw };
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", onAbort);
  }
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly maxTokens?: number;
  private readonly maxAttempts: number;
  private readonly attemptTimeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly onRetry?: (info: RetryInfo) => void;

  constructor(options: OpenAiCompatibleOptions) {
    this.name = options.name;
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.model = options.model;
    this.maxTokens = options.maxTokens;
    this.maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? 2));
    this.attemptTimeoutMs = Math.max(1, Math.trunc(options.attemptTimeoutMs ?? 60_000));
    this.retryDelayMs = Math.max(0, Math.trunc(options.retryDelayMs ?? 500));
    this.onRetry = options.onRetry;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const url = `${this.baseUrl}/chat/completions`;
    const init: RequestInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`
      },
      body: JSON.stringify({
        model: this.model,
        messages: request.messages.map(toApiMessage),
        tools: request.tools.length
          ? request.tools.map((tool) => ({
              type: "function",
              function: { name: tool.name, description: tool.description, parameters: tool.parameters }
            }))
          : undefined,
        tool_choice: request.tools.length ? "auto" : undefined,
        stream: false,
        max_tokens: this.maxTokens
      })
    };

    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (request.signal.aborted) throw abortReason(request.signal, "Aborted");

      let outcome: { status: number; ok: boolean; raw: string };
      try {
        outcome = await requestWithTimeout(url, init, request.signal, this.attemptTimeoutMs);
      } catch (error) {
        if (request.signal.aborted) throw error;
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt < this.maxAttempts) {
          this.notifyRetry(attempt + 1, undefined, lastError.message);
          await delay(this.retryDelayMs * attempt, request.signal);
          continue;
        }
        throw lastError;
      }

      if (!outcome.ok) {
        lastError = new Error(
          `${this.name} API HTTP ${outcome.status}: ${outcome.raw.slice(0, 500)}`
        );
        if (isRetryableStatus(outcome.status) && attempt < this.maxAttempts) {
          this.notifyRetry(attempt + 1, outcome.status, `HTTP ${outcome.status}`);
          await delay(this.retryDelayMs * attempt, request.signal);
          continue;
        }
        throw lastError;
      }

      const data = JSON.parse(outcome.raw) as ApiResponse;
      const message = data.choices?.[0]?.message;
      if (!message) {
        throw new Error(data.error?.message ?? `${this.name} API returned no message`);
      }

      const toolCalls: ToolCall[] = (message.tool_calls ?? []).map((call, index) => ({
        id: call.id ?? `call_${index + 1}`,
        name: call.function?.name ?? "unknown_tool",
        arguments: parseArguments(call.function?.arguments)
      }));

      const usage = parseUsage(data.usage);
      return {
        content: message.content ?? "",
        toolCalls,
        ...(usage ? { usage } : {})
      };
    }

    throw lastError ?? new Error(`${this.name} API request failed`);
  }

  private notifyRetry(attempt: number, status: number | undefined, reason: string): void {
    try {
      this.onRetry?.({
        attempt,
        maxAttempts: this.maxAttempts,
        ...(status === undefined ? {} : { status }),
        reason
      });
    } catch {
      // Logging must never break the request path.
    }
  }
}
