import {
  sanitizeLesson,
  type ToolMemoryEntry,
  type ToolMemorySnapshot,
  type ToolMemoryToolSummary
} from "../../core/plugins/tool-experience-memory";

const MAX_DETAIL_ENTRIES = 20;

export interface FormatToolMemoryOptions {
  all?: boolean;
  now?: Date;
}

function formatDate(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value.slice(0, 40);
  const pad = (part: number): string => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate()
  )}`;
}

function entryExpired(entry: ToolMemoryEntry, nowMs: number): boolean {
  if (!entry.expiresAt) return false;
  const expiresAt = Date.parse(entry.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= nowMs;
}

function successRate(entry: ToolMemoryEntry): number {
  const rate = entry.outcome.metrics.successRate;
  if (typeof rate === "number" && Number.isFinite(rate)) {
    return Math.min(1, Math.max(0, rate));
  }
  return entry.outcome.success ? 1 : 0;
}

function compareEntries(left: ToolMemoryEntry, right: ToolMemoryEntry): number {
  return (
    right.confidence - left.confidence ||
    Date.parse(right.lastUsedAt) - Date.parse(left.lastUsedAt)
  );
}

function averageConfidence(entries: readonly ToolMemoryEntry[]): number {
  if (entries.length === 0) return 0;
  const total = entries.reduce((sum, entry) => sum + entry.confidence, 0);
  return total / entries.length;
}

function latestUsedAt(entries: readonly ToolMemoryEntry[]): string {
  let latest = "";
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    const value = Date.parse(entry.lastUsedAt);
    if (Number.isFinite(value) && value > latestMs) {
      latestMs = value;
      latest = entry.lastUsedAt;
    }
  }
  return latest;
}

function formatEntry(
  index: number,
  entry: ToolMemoryEntry,
  nowMs: number
): string[] {
  const expired = entryExpired(entry, nowMs);
  const scope =
    entry.scope.length > 120 ? `${entry.scope.slice(0, 119)}…` : entry.scope;
  const parts = [
    entry.confidence.toFixed(2),
    scope,
    `观察 ${entry.observations}`,
    `成功率 ${Math.round(successRate(entry) * 100)}%`
  ];
  const averageDuration = entry.outcome.metrics.avgDurationMs;
  if (typeof averageDuration === "number" && Number.isFinite(averageDuration)) {
    parts.push(`平均 ${Math.round(averageDuration)} ms`);
  }
  if (!entry.outcome.success) parts.push("失败");
  if (expired) parts.push("已过期");

  const lines = [`${expired ? "○" : "●"} ${index}. ${parts.join(" · ")}`];
  const lesson = sanitizeLesson(entry.lesson);
  if (lesson) lines.push(`    经验: ${lesson}`);
  const times = [
    formatDate(entry.lastUsedAt) && `最近 ${formatDate(entry.lastUsedAt)}`,
    formatDate(entry.expiresAt) && `过期 ${formatDate(entry.expiresAt)}`
  ].filter((value): value is string => Boolean(value));
  if (times.length > 0) lines.push(`    ${times.join(" · ")}`);
  return lines;
}

function formatToolSummary(tool: ToolMemoryToolSummary): string {
  const latest = latestUsedAt(tool.entries);
  const details = [`${tool.entries.length} 条`];
  if (tool.entries.length > 0) {
    details.push(`平均置信度 ${averageConfidence(tool.entries).toFixed(2)}`);
  }
  if (latest) details.push(`最近 ${formatDate(latest)}`);
  return `● ${tool.tool}  ${details.join(" · ")}`;
}

export function formatToolMemorySnapshot(
  snapshot: ToolMemorySnapshot,
  filter = "",
  options: FormatToolMemoryOptions = {}
): string[] {
  const nowMs = (options.now ?? new Date()).getTime();
  const requested = filter.trim().toLowerCase().replace(/\.dsh$/, "");

  if (!requested) {
    if (snapshot.tools.length === 0) {
      return [
        "[记忆] 暂无工具经验。",
        `目录: ${snapshot.directory}`,
        "运行 Agent 任务后会自动生成。"
      ];
    }
    const total = snapshot.tools.reduce(
      (sum, tool) => sum + tool.entries.length,
      0
    );
    return [
      `[记忆] 工具经验（只读） · ${snapshot.tools.length} 个工具 · ${total} 条`,
      `目录: ${snapshot.directory}`,
      "",
      ...snapshot.tools.map(formatToolSummary),
      "",
      "输入 /memory <工具名> 查看具体经验，--all 显示全部条目。"
    ];
  }

  const tool = snapshot.tools.find(
    (candidate) => candidate.tool.toLowerCase() === requested
  );
  if (!tool) {
    const available = snapshot.tools.map((candidate) => candidate.tool);
    return [
      `[记忆] 未找到工具: ${filter.trim()}`,
      `可用工具: ${available.length > 0 ? available.join(", ") : "（暂无）"}`
    ];
  }

  const sorted = [...tool.entries].sort(compareEntries);
  const shown = options.all ? sorted : sorted.slice(0, MAX_DETAIL_ENTRIES);
  const lines = [
    `[记忆] ${tool.tool} · ${tool.entries.length} 条`,
    `文件: ${snapshot.directory}/${tool.tool}.dsh · 更新 ${
      formatDate(tool.updatedAt) || "未知"
    }`
  ];
  if (shown.length > 0) lines.push("");
  shown.forEach((entry, index) => {
    lines.push(...formatEntry(index + 1, entry, nowMs));
  });
  if (shown.length < sorted.length) {
    lines.push(
      `… 另有 ${sorted.length - shown.length} 条；输入 /memory ${
        tool.tool
      } --all 查看全部。`
    );
  }
  return lines;
}