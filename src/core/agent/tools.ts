import type { ToolCall, ToolSchema } from "../llm/types";
import type {
  ToolContext,
  ToolDefinition,
  ToolExecutionResult
} from "./types";

const MAX_RESULT_CHARS = 12_000;
const TRUNCATION_SUFFIX = "\n...[truncated]";
const FIELD_TRUNCATION_SUFFIX = "...[truncated]";

function serialize(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function maxStringLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) {
    return value.reduce((max, item) => Math.max(max, maxStringLength(item)), 0);
  }
  if (value && typeof value === "object") {
    return Object.values(value).reduce(
      (max, item) => Math.max(max, maxStringLength(item)),
      0
    );
  }
  return 0;
}

function trimLongStrings(value: unknown, limit: number): unknown {
  if (typeof value === "string") {
    if (value.length <= limit) return value;
    if (limit <= 0) return "";
    if (limit <= FIELD_TRUNCATION_SUFFIX.length) {
      return FIELD_TRUNCATION_SUFFIX.slice(0, limit);
    }
    return `${value.slice(0, limit - FIELD_TRUNCATION_SUFFIX.length)}${FIELD_TRUNCATION_SUFFIX}`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => trimLongStrings(item, limit));
  }
  if (value && typeof value === "object") {
    const trimmed: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      trimmed[key] = trimLongStrings(item, limit);
    }
    return trimmed;
  }
  return value;
}

function truncateResult(value: unknown, maxResultChars: number): string {
  const serialized = serialize(value);
  if (serialized.length <= maxResultChars) return serialized;
  if (value !== null && typeof value === "object") {
    const longest = maxStringLength(value);
    if (longest > 0) {
      let low = 0;
      let high = Math.min(longest, maxResultChars);
      let best: string | undefined;
      while (low <= high) {
        const limit = Math.floor((low + high) / 2);
        const candidate = serialize(trimLongStrings(value, limit));
        if (candidate.length <= maxResultChars) {
          best = candidate;
          low = limit + 1;
        } else {
          high = limit - 1;
        }
      }
      if (best !== undefined) return best;
    }
  }
  return `${serialized.slice(0, maxResultChars)}${TRUNCATION_SUFFIX}`;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`tool already registered: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  schemas(): ToolSchema[] {
    return [...this.tools.values()].map(({ name, description, parameters }) => ({
      name,
      description,
      parameters
    }));
  }

  async execute(call: ToolCall, context: ToolContext): Promise<ToolExecutionResult> {
    const tool = this.tools.get(call.name);
    const startedAt = Date.now();
    if (!tool) {
      return {
        callId: call.id,
        name: call.name,
        content: `Unknown tool: ${call.name}`,
        isError: true,
        durationMs: 0
      };
    }

    try {
      if (context.signal.aborted) throw new Error("tool execution cancelled");
      const result = await tool.execute(call.arguments, context);
      const maxResultChars = tool.maxResultChars ?? MAX_RESULT_CHARS;
      return {
        callId: call.id,
        name: call.name,
        content: truncateResult(result, maxResultChars),
        isError: false,
        durationMs: Date.now() - startedAt
      };
    } catch (error) {
      return {
        callId: call.id,
        name: call.name,
        content: `Tool failed: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
        durationMs: Date.now() - startedAt
      };
    }
  }
}
