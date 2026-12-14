import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { ToolCall } from "../core/llm/types";
import type { SessionRecord } from "../core/session/types";

const TRACE_BUDGET_BYTES = 3_500_000;
const INITIAL_FIELD_LIMIT = 12_000;
const MIN_FIELD_LIMIT = 500;
const MAX_ANSWER_BYTES = 900_000;
const MAX_TOTAL_OUTPUT_BYTES = 12 * 1024 * 1024;
const MAX_OUTPUTS = 100;

export interface HarnessOutput {
  path: string;
  content: string;
}

export type HarnessTraceRecord =
  | {
      role: "system" | "user" | "context" | "assistant";
      turn: number;
      time: number;
      content: string;
      source?: string;
    }
  | {
      role: "tool";
      turn: number;
      time: number;
      end_time: number;
      name: string;
      arguments: Record<string, unknown>;
      result: string;
    };

export function truncateUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;
  if (maxBytes <= 0) return "";
  let end = maxBytes;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buffer.subarray(0, end).toString("utf8");
}

function nonEmpty(text: string, fallback: string): string {
  return text.trim() ? text : fallback;
}

function extractAttachmentUrls(prompt: string): Map<string, string> {
  const links = new Map<string, string>();
  for (const match of prompt.matchAll(/!?\[([^\]]*)\]\(([^)\s]+)\)/g)) {
    const label = match[1] ?? "";
    const url = match[2] ?? "";
    if (label.includes("附件") && /^https?:\/\//i.test(url)) {
      links.set(url, label);
    }
  }
  return links;
}

function stripAttachmentTargets(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (match, label: string) =>
      label.includes("附件") ? label : match
    )
    .replace(/\[([^\]]*)\]\([^)]*\)/g, (match, label: string) =>
      label.includes("附件") ? label : match
    );
}

function redactAttachmentUrls(
  text: string,
  links: ReadonlyMap<string, string>
): string {
  let result = text;
  for (const [url, label] of links) {
    result = result.split(url).join(label);
  }
  return result;
}

function redactSecrets(
  text: string,
  secrets: readonly string[] | undefined
): string {
  if (!secrets?.length) return text;
  let result = text;
  for (const secret of secrets) {
    if (!secret) continue;
    result = result.split(secret).join("[redacted]");
  }
  return result;
}

function redactText(
  text: string,
  links: ReadonlyMap<string, string>,
  secrets: readonly string[]
): string {
  return redactSecrets(redactAttachmentUrls(text, links), secrets);
}

function redactValue(
  value: unknown,
  links: ReadonlyMap<string, string>,
  secrets: readonly string[]
): unknown {
  if (typeof value === "string") return redactText(value, links, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, links, secrets));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        redactValue(item, links, secrets)
      ])
    );
  }
  return value;
}

function eventTime(record: SessionRecord, fallback: number): number {
  const parsed = Date.parse(record.at);
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : fallback;
}

export interface BuildTraceOptions {
  systemPrompt: string;
  userPrompt: string;
  events: readonly SessionRecord[];
  startedAt?: number;
  secrets?: readonly string[];
}

/**
 * Converts DeepSeek-Harness session events into the trace schema required by
 * harness-bench: one JSON object per line, seq implicit, records grouped by turn.
 */
export function buildHarnessTrace(
  options: BuildTraceOptions
): HarnessTraceRecord[] {
  const startedAt = options.startedAt ?? Date.now();
  const firstTime = options.events.length
    ? eventTime(options.events[0]!, startedAt)
    : startedAt;
  const attachmentUrls = extractAttachmentUrls(options.userPrompt);
  const secrets = options.secrets ?? [];
  const records: HarnessTraceRecord[] = [
    {
      role: "system",
      turn: 0,
      time: firstTime,
      content: nonEmpty(options.systemPrompt, "(empty system prompt)")
    },
    {
      role: "user",
      turn: 1,
      time: firstTime,
      content: nonEmpty(
        stripAttachmentTargets(options.userPrompt),
        "(empty prompt)"
      )
    }
  ];
  const pending = new Map<string, { call: ToolCall; turn: number }>();
  let step = 0;
  let lastTime = firstTime;

  for (const event of options.events) {
    const time = Math.max(lastTime, eventTime(event, lastTime));
    lastTime = time;
    if (event.type === "assistant/message") {
      step += 1;
      for (const call of event.message.toolCalls ?? []) {
        pending.set(call.id, { call, turn: step });
      }
      if (event.message.content.trim()) {
        records.push({
          role: "assistant",
          turn: step,
          time,
          content: event.message.content
        });
      }
      continue;
    }
    if (event.type === "tool/result") {
      const match = pending.get(event.result.callId);
      pending.delete(event.result.callId);
      records.push({
        role: "tool",
        turn: match?.turn ?? Math.max(1, step),
        time,
        end_time: time + Math.max(0, Math.trunc(event.result.durationMs)),
        name: nonEmpty(event.result.name || match?.call.name || "", "unknown_tool"),
        arguments: match?.call.arguments ?? {},
        result: nonEmpty(event.result.content, "(empty tool result)")
      });
    }
  }
  return records.map((record) => {
    if (record.role === "tool") {
      return {
        ...record,
        arguments: redactValue(
          record.arguments,
          attachmentUrls,
          secrets
        ) as Record<string, unknown>,
        result: redactText(record.result, attachmentUrls, secrets)
      };
    }
    return {
      ...record,
      content: redactText(record.content, attachmentUrls, secrets)
    };
  });
}

function shrinkArguments(
  args: Record<string, unknown>,
  limit: number
): Record<string, unknown> {
  let json: string;
  try {
    json = JSON.stringify(args) ?? "{}";
  } catch {
    return { note: "unserializable arguments" };
  }
  if (Buffer.byteLength(json, "utf8") <= limit) return args;
  return { note: truncateUtf8(json, Math.max(0, limit - 20)) };
}

function toSerializable(
  record: HarnessTraceRecord,
  seq: number,
  fieldLimit: number
): Record<string, unknown> {
  if (record.role === "tool") {
    return {
      seq,
      turn: record.turn,
      time: record.time,
      end_time: record.end_time,
      role: "tool",
      name: truncateUtf8(record.name, fieldLimit),
      arguments: shrinkArguments(record.arguments, fieldLimit),
      result: truncateUtf8(record.result, fieldLimit)
    };
  }
  return {
    seq,
    turn: record.turn,
    time: record.time,
    role: record.role,
    content: truncateUtf8(record.content, fieldLimit)
  };
}

function serializeRecords(
  records: readonly HarnessTraceRecord[],
  fieldLimit: number
): { text: string; bytes: number } {
  const lines = records.map((record, index) =>
    JSON.stringify(toSerializable(record, index, fieldLimit))
  );
  const text = lines.join("\n") + "\n";
  return { text, bytes: Buffer.byteLength(text, "utf8") };
}

export function serializeHarnessTrace(
  records: readonly HarnessTraceRecord[],
  budget = TRACE_BUDGET_BYTES
): string {
  let fieldLimit = INITIAL_FIELD_LIMIT;
  let selected = [...records];
  for (;;) {
    const serialized = serializeRecords(selected, fieldLimit);
    if (serialized.bytes <= budget) return serialized.text;
    if (fieldLimit <= MIN_FIELD_LIMIT) break;
    fieldLimit = Math.max(MIN_FIELD_LIMIT, Math.floor(fieldLimit / 2));
  }

  while (
    selected.length > 2 &&
    serializeRecords(selected, MIN_FIELD_LIMIT).bytes > budget
  ) {
    const middle = selected
      .slice(1, -1)
      .filter((_, index) => index % 2 === 0);
    selected = [selected[0]!, ...middle, selected[selected.length - 1]!];
  }
  return serializeRecords(selected, MIN_FIELD_LIMIT).text;
}

export interface HarnessSubmission {
  answer: string;
  trace: string;
  outputs: HarnessOutput[];
}

function sanitizeAnswerMarkers(answer: string): string {
  return answer
    .replaceAll("<hb_result>", "‹hb_result›")
    .replaceAll("</hb_result>", "‹/hb_result›");
}

export function buildHarnessSubmission(submission: HarnessSubmission): string {
  const answer =
    truncateUtf8(sanitizeAnswerMarkers(submission.answer.trim()), MAX_ANSWER_BYTES) ||
    "（模型未返回内容）";
  const body = {
    answer,
    trace: submission.trace,
    outputs: submission.outputs
  };
  return `<hb_result>${JSON.stringify(body)}</hb_result>`;
}

async function walkOutputFiles(
  directory: string,
  excluded: ReadonlySet<string>,
  files: string[]
): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "agent-sessions") {
        continue;
      }
      await walkOutputFiles(absolute, excluded, files);
      continue;
    }
    if (!entry.isFile() || excluded.has(absolute)) continue;
    if (entry.name.endsWith(".tmp")) continue;
    files.push(absolute);
  }
}

/**
 * harvest files created in the agent cwd so harness-bench can upload them.
 * The runner accepts any regular file, up to 100 outputs and 12 MiB total.
 */
export async function collectHarnessOutputs(
  cwd: string,
  exclude: readonly string[] = []
): Promise<HarnessOutput[]> {
  const excluded = new Set(exclude.map((entry) => path.resolve(cwd, entry)));
  const files: string[] = [];
  await walkOutputFiles(cwd, excluded, files);
  files.sort();

  const outputs: HarnessOutput[] = [];
  let totalBytes = 0;
  for (const file of files) {
    if (outputs.length >= MAX_OUTPUTS) break;
    let info;
    try {
      info = await lstat(file);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    if (totalBytes + info.size > MAX_TOTAL_OUTPUT_BYTES) continue;
    const relative = path.relative(cwd, file).split(path.sep).join("/");
    if (!relative || relative.startsWith("../") || path.isAbsolute(relative)) {
      continue;
    }
    if (/[\\:\0]/.test(relative)) continue;
    totalBytes += info.size;
    outputs.push({
      path: relative,
      content: `采集/生成的文件：${relative}`
    });
  }
  return outputs;
}