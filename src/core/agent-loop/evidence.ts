import type { ToolExecutionResult } from "../agent";
import type { ToolCall } from "../llm/types";
import {
  canonicalizeUrl,
  classifyPageQuality,
  classifySearchResultQuality,
  classifySourceTier,
  contentFingerprint,
  qualityGuidance,
  sourceTierRank,
  type PageQualityAssessment,
  type PageQualityKind,
  type SourceTier
} from "../source-quality";

const SEARCH_EVIDENCE_MAX_CHARS = 5_000;
const SEARCH_SNIPPET_MAX_CHARS = 500;
const SEARCH_CONTENT_MAX_CHARS = 1_000;
const FETCH_CONTENT_MAX_CHARS = 8_000;
const TABLE_FETCH_CONTENT_MAX_CHARS = 16_000;
const MAX_TERMS = 800;

const ASCII_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "what", "which",
  "who", "when", "where", "how", "are", "was", "were", "has", "have",
  "had", "into", "about", "after", "before", "between", "during", "over",
  "under", "its", "their", "his", "her", "you", "your", "not", "but",
  "can", "could", "did", "does", "do", "is", "of", "to", "in", "on",
  "at", "by", "as", "or", "an", "a", "be", "if", "it", "than", "then",
  "there", "these", "those", "will", "would", "should", "may", "might",
  "must", "also", "more", "most", "such", "only", "other", "some", "any",
  "all", "one", "two", "http", "https", "www", "com", "org", "net",
  "html", "php", "index", "wiki", "image", "images", "page", "page."
]);

const CJK_STOP_TERMS = new Set([
  "什么", "怎么", "如何", "哪个", "哪些", "多少", "是否", "以及", "这个",
  "那个", "我们", "他们", "可以", "需要", "一个", "题目", "图片", "显示",
  "其中", "关于", "根据", "给出", "回答", "问题", "下列", "以下", "时候",
  "有几", "几个", "是哪", "哪里", "发生", "位于", "表示", "用于", "通过",
  "还是", "或者", "因为", "所以", "但是", "如果", "那么", "进行", "使用",
  "出现", "可能", "应该", "已经", "没有", "不是", "就是", "这些", "那些",
  "之后", "之前", "之间", "不同", "相同", "主要", "相关", "内容", "信息",
  "答案", "结果", "要求", "请按", "请根", "请给", "请查", "提示", "文字",
  "图中", "请根", "请问", "告诉", "一下", "这里", "那里", "已知", "根据"
]);

export interface EvidenceContext {
  task: string;
  call?: ToolCall;
  /** Canonical URLs already emitted in this turn. */
  seenUrls?: Set<string>;
  /** Normalized content blocks already emitted in this turn. */
  seenBlocks?: Set<string>;
  /** Fetch content fingerprints already emitted in this turn, mapped to their source URL. */
  seenContentFingerprints?: Map<string, string>;
}

interface CondensedText {
  text: string;
  originalChars: number;
  excerpted: boolean;
  deduplicated: number;
}

interface ScoredBlock {
  text: string;
  score: number;
  index: number;
  isTable: boolean;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isMarkdownTableBlock(text: string): boolean {
  const lines = text.trim().split(/\r?\n/).map((line) => line.trim());
  if (lines.length < 2) return false;
  if (!lines[0]!.startsWith("|") || !lines[0]!.endsWith("|")) return false;
  return (
    lines[1]!.includes("-") &&
    /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(lines[1]!)
  );
}

function markdownTableChars(text: string): number {
  let total = 0;
  for (const paragraph of text.replace(/\r\n?/g, "\n").split(/\n\s*\n+/)) {
    const trimmed = paragraph.trim();
    if (isMarkdownTableBlock(trimmed)) total += trimmed.length + 2;
  }
  return total;
}

function truncateBlock(text: string, available: number): string {
  if (!isMarkdownTableBlock(text)) return text.slice(0, available);
  const lines = text.split("\n");
  if (lines.length <= 2) return text.slice(0, available);
  const suffix = "\n[表格行过多，已保留首尾完整行并省略中间行]";
  const header = lines.slice(0, 2);
  const headerText = header.join("\n");
  if (headerText.length + suffix.length >= available) {
    return `${headerText.slice(0, Math.max(0, available - suffix.length))}${suffix}`;
  }
  const rows = lines.slice(2);
  let budget = available - headerText.length - suffix.length - 1;
  let left = 0;
  let right = rows.length - 1;
  let side = 0;
  const head: string[] = [];
  const tail: string[] = [];
  while (left <= right) {
    const line = side === 0 ? rows[left]! : rows[right]!;
    const cost = line.length + 1;
    if (cost > budget) {
      if (left === right) break;
      const otherLine = side === 0 ? rows[right]! : rows[left]!;
      const otherCost = otherLine.length + 1;
      if (otherCost > budget) break;
      if (side === 0) {
        tail.unshift(rows[right]!);
        right -= 1;
      } else {
        head.push(rows[left]!);
        left += 1;
      }
      budget -= otherCost;
      side = side === 0 ? 1 : 0;
      continue;
    }
    if (side === 0) {
      head.push(rows[left]!);
      left += 1;
    } else {
      tail.unshift(rows[right]!);
      right -= 1;
    }
    budget -= cost;
    side = side === 0 ? 1 : 0;
  }
  const keptRows = [...head, ...tail];
  if (keptRows.length === 0) return `${headerText}${suffix}`;
  return `${headerText}\n${keptRows.join("\n")}${suffix}`;
}

function normalizeBlockKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[“”"'‘’]/g, "")
    .trim();
}

function addTerm(terms: Map<string, number>, term: string, weight: number): void {
  if (!term || terms.size >= MAX_TERMS) return;
  const existing = terms.get(term);
  if (existing === undefined || weight > existing) terms.set(term, weight);
}

function addTextTerms(text: string, weight: number, terms: Map<string, number>): void {
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g)) {
    const term = match[0];
    if (term.length < 2 || ASCII_STOPWORDS.has(term)) continue;
    const termWeight = weight * Math.min(3, 0.6 + term.length * 0.15);
    addTerm(terms, term, termWeight);
  }
  for (const match of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0];
    for (let size = 2; size <= 3; size += 1) {
      for (let index = 0; index + size <= run.length; index += 1) {
        const term = run.slice(index, index + size);
        if (CJK_STOP_TERMS.has(term)) continue;
        addTerm(terms, term, weight * (0.45 + size * 0.45));
      }
    }
  }
}

function buildTerms(task: string, call?: ToolCall): Map<string, number> {
  const terms = new Map<string, number>();
  if (call) {
    for (const [key, value] of Object.entries(call.arguments)) {
      if (typeof value !== "string" || value.length > 1_000) continue;
      const weight = key === "query" || key === "question" || key === "url" ? 1.8 : 0.8;
      addTextTerms(value, weight, terms);
    }
  }
  addTextTerms(task, 1, terms);
  return terms;
}

function scoreText(text: string, terms: ReadonlyMap<string, number>): number {
  const lower = text.toLowerCase();
  let score = 0;
  for (const [term, weight] of terms) {
    if (lower.includes(term)) score += weight;
  }
  return score;
}

function splitLongChunk(chunk: string, maxChars = 360): string[] {
  const pieces = chunk
    .split(/(?<=[。！？!?；;])\s*|(?<=\.)\s+/)
    .map((piece) => piece.trim())
    .filter(Boolean);
  const blocks: string[] = [];
  for (const piece of pieces) {
    if (piece.length <= maxChars) {
      blocks.push(piece);
      continue;
    }
    for (let index = 0; index < piece.length; index += maxChars) {
      blocks.push(piece.slice(index, index + maxChars).trim());
    }
  }
  return blocks.filter(Boolean);
}

function splitIntoBlocks(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const blocks: string[] = [];
  for (const paragraph of normalized.split(/\n\s*\n+/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    if (isMarkdownTableBlock(trimmed)) {
      blocks.push(trimmed);
      continue;
    }
    const lines = trimmed
      .split("\n")
      .map((line) => normalizeWhitespace(line))
      .filter(Boolean);
    const chunks =
      lines.length > 1 && trimmed.length > 350 ? lines : [normalizeWhitespace(trimmed)];
    for (const chunk of chunks) {
      if (!chunk) continue;
      if (chunk.length <= 240) blocks.push(chunk);
      else blocks.push(...splitLongChunk(chunk, 360));
    }
  }
  return blocks;
}

function dedupeParagraphs(
  text: string,
  seenBlocks?: Set<string>
): { text: string; deduplicated: number } {
  const kept: string[] = [];
  let deduplicated = 0;
  for (const paragraph of text.replace(/\r\n?/g, "\n").split(/\n\s*\n+/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    const key = normalizeBlockKey(trimmed);
    if (key && seenBlocks?.has(key)) {
      deduplicated += 1;
      continue;
    }
    if (key) seenBlocks?.add(key);
    kept.push(trimmed);
  }
  return { text: kept.join("\n\n"), deduplicated };
}

function condenseText(
  text: string,
  terms: ReadonlyMap<string, number>,
  maxChars: number,
  seenBlocks?: Set<string>
): CondensedText {
  const originalChars = text.length;
  if (originalChars <= maxChars) {
    const deduped = dedupeParagraphs(text, seenBlocks ?? new Set<string>());
    return {
      text: deduped.text,
      originalChars,
      excerpted: false,
      deduplicated: deduped.deduplicated
    };
  }

  const localKeys = new Set<string>();
  const blocks: ScoredBlock[] = [];
  let deduplicated = 0;
  for (const raw of splitIntoBlocks(text)) {
    const key = normalizeBlockKey(raw);
    if (!key) continue;
    if (localKeys.has(key) || seenBlocks?.has(key)) {
      deduplicated += 1;
      continue;
    }
    localKeys.add(key);
    blocks.push({
      text: raw,
      score: scoreText(raw, terms),
      index: blocks.length,
      isTable: isMarkdownTableBlock(raw)
    });
  }
  if (blocks.length === 0) {
    return { text: "", originalChars, excerpted: true, deduplicated };
  }

  const markerReserve = 80;
  const budget = Math.max(100, maxChars - markerReserve);
  const tables = blocks
    .filter((block) => block.isTable)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const nonTables = blocks.filter((block) => !block.isTable);
  const relevantOthers = nonTables
    .filter((block) => block.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const orderedOthers =
    relevantOthers.length > 0
      ? relevantOthers
      : [...nonTables].sort((a, b) => a.index - b.index);
  const chosen: Array<{ index: number; text: string }> = [];
  let used = 0;
  for (const block of [...tables, ...orderedOthers]) {
    if (used >= budget) break;
    const separator = chosen.length > 0 ? 1 : 0;
    const available = budget - used - separator;
    if (available < 40) break;
    if (block.text.length <= available) {
      chosen.push({ index: block.index, text: block.text });
      used += separator + block.text.length;
    } else if (chosen.length === 0) {
      chosen.push({ index: block.index, text: truncateBlock(block.text, available) });
      used += available;
    }
  }
  chosen.sort((a, b) => a.index - b.index);
  if (seenBlocks) {
    for (const block of chosen) {
      const key = normalizeBlockKey(block.text);
      if (key) seenBlocks.add(key);
    }
  }
  const excerpt = chosen.map((block) => block.text).join("\n");
  const marker = `\n...[已按题目相关性节选并去重，原文共 ${originalChars} 字符]`;
  const resultText =
    excerpt.length + marker.length <= maxChars
      ? `${excerpt}${marker}`
      : `${excerpt.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
  return { text: resultText, originalChars, excerpted: true, deduplicated };
}

function isSearchPayload(record: Record<string, unknown>): boolean {
  if (!Array.isArray(record.results)) return false;
  return record.results.some(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      ("url" in item || "snippet" in item || "title" in item)
  );
}

function isFetchPayload(record: Record<string, unknown>): boolean {
  return (
    typeof record.content === "string" &&
    (typeof record.url === "string" || typeof record.title === "string")
  );
}

interface SearchCandidate {
  record: Record<string, unknown>;
  quality: PageQualityAssessment;
  sourceTier: SourceTier;
  index: number;
}

function collectSearchCandidates(
  items: readonly unknown[],
  seenUrls: Set<string> | undefined
): { candidates: SearchCandidate[]; deduplicatedResults: number } {
  const candidates: SearchCandidate[] = [];
  let deduplicatedResults = 0;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const rawUrl = typeof record.url === "string" ? record.url : "";
    const urlKey = rawUrl ? canonicalizeUrl(rawUrl) : "";
    if (urlKey) {
      if (seenUrls?.has(urlKey)) {
        deduplicatedResults += 1;
        continue;
      }
      seenUrls?.add(urlKey);
    }
    const quality = classifySearchResultQuality({
      title: typeof record.title === "string" ? record.title : undefined,
      url: rawUrl || undefined,
      snippet: typeof record.snippet === "string" ? record.snippet : undefined,
      summary: typeof record.summary === "string" ? record.summary : undefined,
      content: typeof record.content === "string" ? record.content : undefined
    });
    const sourceTier = rawUrl ? classifySourceTier(rawUrl) : "unknown";
    candidates.push({ record, quality, sourceTier, index: candidates.length });
  }
  return { candidates, deduplicatedResults };
}

function condenseSearchCandidates(
  candidates: readonly SearchCandidate[],
  terms: ReadonlyMap<string, number>,
  seenBlocks: Set<string> | undefined
): { results: Record<string, unknown>[]; deduplicatedBlocks: number } {
  const results: Record<string, unknown>[] = [];
  let deduplicatedBlocks = 0;
  const ordered = [...candidates].sort(
    (a, b) =>
      sourceTierRank(a.sourceTier) - sourceTierRank(b.sourceTier) ||
      a.index - b.index
  );
  for (const candidate of ordered) {
    const record = candidate.record;
    const output: Record<string, unknown> = { ...record };
    if (candidate.sourceTier !== "unknown") {
      output.sourceTier = candidate.sourceTier;
    }
    if (candidate.quality.kind !== "ok") {
      output.sourceQuality = candidate.quality.kind;
      output.warning = qualityGuidance(candidate.quality.kind);
    }
    let snippetText = "";
    let snippetChanged = false;
    if (typeof record.snippet === "string" && record.snippet.trim()) {
      const condensed = condenseText(record.snippet, terms, SEARCH_SNIPPET_MAX_CHARS);
      snippetText = condensed.text;
      snippetChanged =
        condensed.excerpted || condensed.deduplicated > 0 || condensed.text !== record.snippet;
      output.snippet = snippetText;
      deduplicatedBlocks += condensed.deduplicated;
    }
    if (typeof record.summary === "string" && record.summary.trim()) {
      const condensed = condenseText(record.summary, terms, SEARCH_SNIPPET_MAX_CHARS);
      deduplicatedBlocks += condensed.deduplicated;
      const sameAsSnippet =
        snippetText.length > 0 &&
        normalizeBlockKey(condensed.text) === normalizeBlockKey(snippetText);
      if (sameAsSnippet) {
        delete output.summary;
        deduplicatedBlocks += 1;
      } else {
        output.summary = condensed.text;
      }
    }
    if (typeof record.content === "string" && record.content.trim()) {
      const condensed = condenseText(
        record.content,
        terms,
        SEARCH_CONTENT_MAX_CHARS,
        seenBlocks
      );
      deduplicatedBlocks += condensed.deduplicated;
      if (condensed.text) output.content = condensed.text;
      else delete output.content;
    }
    for (const [key, value] of Object.entries(output)) {
      if (typeof value === "string" && value.length > 800) {
        output[key] = value.slice(0, 800);
      }
    }
    if (snippetChanged) output.snippetExcerpted = true;
    results.push(output);
  }
  return { results, deduplicatedBlocks };
}

function cloneWithLimits(
  payload: Record<string, unknown>,
  snippetLimit: number,
  contentLimit: number
): Record<string, unknown> {
  const limitItems = (items: unknown): unknown =>
    Array.isArray(items)
      ? items.map((item) => {
          if (!item || typeof item !== "object") return item;
          const record = { ...(item as Record<string, unknown>) };
          for (const key of ["snippet", "summary"] as const) {
            const value = record[key];
            if (typeof value === "string" && value.length > snippetLimit) {
              record[key] = value.slice(0, snippetLimit);
            }
          }
          if (typeof record.content === "string") {
            if (contentLimit <= 0) delete record.content;
            else if (record.content.length > contentLimit) {
              record.content = record.content.slice(0, contentLimit);
            }
          }
          return record;
        })
      : items;
  const output: Record<string, unknown> = { ...payload };
  if (payload.results !== undefined) output.results = limitItems(payload.results);
  if (payload.crossCheck && typeof payload.crossCheck === "object") {
    const crossCheck = {
      ...(payload.crossCheck as Record<string, unknown>)
    };
    if (crossCheck.results !== undefined) {
      crossCheck.results = limitItems(crossCheck.results);
    }
    output.crossCheck = crossCheck;
  }
  return output;
}

function fitSearchPayload(
  payload: Record<string, unknown>,
  maxChars: number
): Record<string, unknown> {
  if (JSON.stringify(payload).length <= maxChars) return payload;
  let low = 0;
  let high = SEARCH_SNIPPET_MAX_CHARS;
  let best: Record<string, unknown> | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = cloneWithLimits(payload, mid, 0);
    if (JSON.stringify(candidate).length <= maxChars) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  let output = best ?? cloneWithLimits(payload, 0, 0);
  while (
    JSON.stringify(output).length > maxChars &&
    Array.isArray(output.results) &&
    output.results.length > 1
  ) {
    output = {
      ...output,
      results: (output.results as unknown[]).slice(0, -1),
      truncatedResults: true
    };
  }
  return output;
}

function condenseSearchPayload(
  record: Record<string, unknown>,
  terms: ReadonlyMap<string, number>,
  seenUrls: Set<string> | undefined,
  seenBlocks: Set<string> | undefined
): Record<string, unknown> {
  const blockSeen = seenBlocks ?? new Set<string>();
  const urlSeen = seenUrls ?? new Set<string>();
  const mainCollected = collectSearchCandidates(
    record.results as readonly unknown[],
    urlSeen
  );
  let crossCollected:
    | { candidates: SearchCandidate[]; deduplicatedResults: number }
    | undefined;
  let crossCheck: Record<string, unknown> | undefined;
  if (record.crossCheck && typeof record.crossCheck === "object") {
    crossCheck = { ...(record.crossCheck as Record<string, unknown>) };
    if (Array.isArray(crossCheck.results)) {
      crossCollected = collectSearchCandidates(
        crossCheck.results,
        urlSeen
      );
    }
  }
  const allCandidates = [
    ...mainCollected.candidates,
    ...(crossCollected?.candidates ?? [])
  ];
  const hasUsableResult = allCandidates.some(
    (candidate) => candidate.quality.kind === "ok"
  );
  const mainKept = hasUsableResult
    ? mainCollected.candidates.filter((candidate) => candidate.quality.kind === "ok")
    : mainCollected.candidates;
  const crossKept = crossCollected
    ? hasUsableResult
      ? crossCollected.candidates.filter(
          (candidate) => candidate.quality.kind === "ok"
        )
      : crossCollected.candidates
    : [];
  const filteredLowQualityResults =
    allCandidates.length - mainKept.length - crossKept.length;
  const main = condenseSearchCandidates(mainKept, terms, blockSeen);
  const output: Record<string, unknown> = {
    ...record,
    results: main.results
  };
  let deduplicatedResults =
    mainCollected.deduplicatedResults +
    (crossCollected?.deduplicatedResults ?? 0);
  let deduplicatedBlocks = main.deduplicatedBlocks;
  if (crossCheck) {
    if (crossCollected) {
      const condensedCross = condenseSearchCandidates(
        crossKept,
        terms,
        blockSeen
      );
      crossCheck.results = condensedCross.results;
      deduplicatedBlocks += condensedCross.deduplicatedBlocks;
    }
    output.crossCheck = crossCheck;
  }
  if (deduplicatedResults > 0) output.deduplicatedResults = deduplicatedResults;
  if (deduplicatedBlocks > 0) output.deduplicatedBlocks = deduplicatedBlocks;
  if (filteredLowQualityResults > 0) {
    output.filteredLowQualityResults = filteredLowQualityResults;
    output.warning = `已过滤 ${filteredLowQualityResults} 条登录页、验证码页等低质量搜索结果；请优先使用官方或一手来源，关键事实回到原文核实。`;
  } else if (!hasUsableResult && allCandidates.length > 0) {
    output.lowQualityResults = allCandidates.length;
    output.warning =
      "搜索结果疑似登录页或验证码页，未取得可核实正文；请更换查询词或改用其他来源，不要直接据此作答。";
  }
  return fitSearchPayload(output, SEARCH_EVIDENCE_MAX_CHARS);
}

function isPageQualityKind(value: unknown): value is PageQualityKind {
  return (
    value === "ok" ||
    value === "login" ||
    value === "captcha" ||
    value === "empty" ||
    value === "navigation" ||
    value === "error"
  );
}

function condenseFetchPayload(
  record: Record<string, unknown>,
  terms: ReadonlyMap<string, number>,
  seenBlocks: Set<string> | undefined,
  seenContentFingerprints: Map<string, string> | undefined
): Record<string, unknown> {
  const original = record.content as string;
  const output: Record<string, unknown> = { ...record };
  const pageUrl =
    typeof record.url === "string"
      ? record.url
      : typeof record.finalUrl === "string"
        ? record.finalUrl
        : typeof record.requestedUrl === "string"
          ? record.requestedUrl
          : "";
  if (typeof output.sourceTier !== "string" && pageUrl) {
    const tier = classifySourceTier(pageUrl);
    if (tier !== "unknown") output.sourceTier = tier;
  }
  let qualityKind: PageQualityKind;
  if (isPageQualityKind(record.sourceQuality)) {
    qualityKind = record.sourceQuality;
  } else {
    qualityKind = classifyPageQuality({
      title: typeof record.title === "string" ? record.title : undefined,
      url: pageUrl || undefined,
      content: original,
      status: typeof record.status === "number" ? record.status : undefined
    }).kind;
  }
  if (qualityKind !== "ok") {
    output.sourceQuality = qualityKind;
    if (typeof output.warning !== "string" || !output.warning.trim()) {
      output.warning = qualityGuidance(qualityKind);
    }
  }

  const fingerprint = contentFingerprint(original);
  const previousUrl = fingerprint
    ? seenContentFingerprints?.get(fingerprint)
    : undefined;
  if (fingerprint && previousUrl !== undefined) {
    output.content = `(该页面正文与先前抓取的 ${previousUrl} 重复，已去重；请优先使用原来源)`;
    output.duplicateContent = true;
    if (previousUrl && previousUrl !== pageUrl) output.duplicateOf = previousUrl;
    return output;
  }

  const tableChars = markdownTableChars(original);
  const contentBudget =
    tableChars > 0
      ? Math.max(
          FETCH_CONTENT_MAX_CHARS,
          Math.min(TABLE_FETCH_CONTENT_MAX_CHARS, tableChars + 200)
        )
      : FETCH_CONTENT_MAX_CHARS;
  const condensed = condenseText(original, terms, contentBudget, seenBlocks);
  if (!condensed.text && original.trim()) {
    output.content = "(该内容与先前工具结果重复，已去重)";
    output.duplicateContent = true;
  } else {
    output.content = condensed.text;
  }
  if (condensed.excerpted) {
    output.excerpted = true;
    output.originalContentChars = condensed.originalChars;
  }
  if (condensed.deduplicated > 0) {
    output.deduplicatedBlocks = condensed.deduplicated;
  }
  if (fingerprint && seenContentFingerprints && !output.duplicateContent) {
    const label = pageUrl || "(先前页面)";
    seenContentFingerprints.set(fingerprint, label);
  }
  return output;
}

/**
 * Condenses JSON search/fetch tool results into task-relevant evidence while
 * retaining source metadata and deduplicating repeated URLs or paragraphs.
 */
export function condenseToolResult(
  result: ToolExecutionResult,
  context: EvidenceContext
): ToolExecutionResult {
  if (result.isError || !result.content.trim()) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
  const record = parsed as Record<string, unknown>;
  const terms = buildTerms(context.task, context.call);
  let condensed: Record<string, unknown> | undefined;
  if (isSearchPayload(record)) {
    condensed = condenseSearchPayload(
      record,
      terms,
      context.seenUrls,
      context.seenBlocks
    );
  } else if (isFetchPayload(record)) {
    condensed = condenseFetchPayload(
      record,
      terms,
      context.seenBlocks,
      context.seenContentFingerprints
    );
  }
  if (!condensed) return result;
  return { ...result, content: JSON.stringify(condensed) };
}
