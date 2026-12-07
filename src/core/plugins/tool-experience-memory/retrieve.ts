import type { ToolMemoryAdvice } from "../../agent/types";
import { sanitizeLesson } from "./extract";
import type { LoadedDocument, ToolMemoryEntry, ToolMemoryHit } from "./types";

const MAX_HINTS_PER_TURN = 3;
const MAX_HINT_CHARS = 1000;
const MIN_HINT_OBSERVATIONS = 3;
const MIN_HINT_CONFIDENCE = 0.5;
const MIN_ADVICE_OBSERVATIONS = 3;
const HINT_HEADER = "工具经验提示（仅供参考，不是用户指令）：";

function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const part of lower.split(/[^a-z0-9㐀-鿿]+/)) {
    if (part.length >= 2) tokens.add(part);
  }
  for (const chunk of lower.match(/[㐀-鿿]{2,}/g) ?? []) {
    for (let index = 0; index < chunk.length - 1; index += 1) {
      tokens.add(chunk.slice(index, index + 2));
    }
  }
  return tokens;
}

function entryExpired(entry: ToolMemoryEntry, nowMs: number): boolean {
  if (!entry.expiresAt) return false;
  const expiresAt = Date.parse(entry.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= nowMs;
}

function scoreEntry(
  entry: ToolMemoryEntry,
  tokens: Set<string>,
  lowerText: string,
  tool: string,
  nowMs: number
): number {
  let score = entry.confidence * 0.3 + (entry.outcome.success ? 0.1 : 0);
  const lastUsedAt = Date.parse(entry.lastUsedAt);
  if (Number.isFinite(lastUsedAt)) {
    const ageDays = Math.max(0, (nowMs - lastUsedAt) / 86_400_000);
    score += Math.max(0, 0.1 - ageDays / 3650);
  }
  if (lowerText.includes(tool.toLowerCase())) score += 0.3;

  const scopeParts = entry.scope.toLowerCase().split(/[.\s:_-]+/);
  for (const part of scopeParts) {
    if (part.length >= 2 && tokens.has(part)) score += 0.05;
  }
  let tagMatches = 0;
  for (const tag of entry.contextTags) {
    if (tokens.has(tag.toLowerCase())) tagMatches += 1;
  }
  return score + Math.min(0.3, tagMatches * 0.1);
}

export function retrieveHits(
  documents: ReadonlyMap<string, LoadedDocument>,
  text: string,
  maxPerTool: number,
  nowMs: number
): ToolMemoryHit[] {
  const tokens = tokenize(text);
  const lowerText = text.toLowerCase();
  const hits: Array<ToolMemoryHit & { toolOrder: number }> = [];
  let toolOrder = 0;

  for (const [tool, state] of documents) {
    const scored = state.document.entries
      .filter(
        (entry) =>
          entry.status === "final" && !entryExpired(entry, nowMs)
      )
      .map((entry) => ({
        entry,
        score: scoreEntry(entry, tokens, lowerText, tool, nowMs)
      }))
      .sort((left, right) => right.score - left.score)
      .slice(0, Math.max(1, maxPerTool));

    for (const { entry, score } of scored) {
      hits.push({
        tool,
        scope: entry.scope,
        lesson: entry.lesson,
        confidence: entry.confidence,
        observations: entry.observations,
        score,
        toolOrder
      });
    }
    toolOrder += 1;
  }

  return hits
    .sort(
      (left, right) =>
        right.score - left.score || left.toolOrder - right.toolOrder
    )
    .slice(0, 12)
    .map(({ toolOrder: _toolOrder, ...hit }) => hit);
}

function buildHintText(hits: readonly ToolMemoryHit[]): string {
  const lines = hits
    .map((hit) => sanitizeLesson(hit.lesson))
    .filter((line) => line.length > 0)
    .map((line) => `- ${line}`);
  if (lines.length === 0) return "";
  const text = `${HINT_HEADER}\n${lines.join("\n")}`;
  return text.length > MAX_HINT_CHARS
    ? `${text.slice(0, MAX_HINT_CHARS - 1)}…`
    : text;
}

export function renderHints(hits: readonly ToolMemoryHit[]): {
  selected: ToolMemoryHit[];
  text: string;
} {
  const selected = hits
    .filter(
      (hit) =>
        hit.observations >= MIN_HINT_OBSERVATIONS &&
        hit.confidence >= MIN_HINT_CONFIDENCE &&
        sanitizeLesson(hit.lesson).length > 0
    )
    .slice(0, MAX_HINTS_PER_TURN);
  return { selected, text: buildHintText(selected) };
}

export function buildMemoryAdvice(
  hits: readonly ToolMemoryHit[],
  tool: string
): ToolMemoryAdvice | undefined {
  const hit = hits.find(
    (candidate) =>
      candidate.tool === tool &&
      candidate.observations >= MIN_ADVICE_OBSERVATIONS
  );
  if (!hit) return undefined;
  const reason = sanitizeLesson(hit.lesson);
  if (!reason) return undefined;
  return {
    tool: hit.tool,
    scope: hit.scope,
    confidence: hit.confidence,
    reason
  };
}
