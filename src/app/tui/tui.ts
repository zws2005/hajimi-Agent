import readline from "node:readline";
import { PassThrough } from "node:stream";
import { sanitizeTerminalText } from "../../utils/normalize";
import type { AppRuntime, SessionSummary } from "../runtime";
import type { ChatMessage, TurnTokenUsage } from "../../core/llm";
import { formatToolMemorySnapshot } from "./memory-format";
import { LOGO_ROWS, LOGO_WIDTH } from "./logo";

const HELP = [
  "/help              显示帮助",
  "/crawl [网址]      抓取网页、商品评论、视频评论或电影评论",
  "/crawl 网址 --pages 5  指定评论加载批次数",
  "/crawl 网址 --compact  评论 CSV 省略 extra_json",
  "/web-fetch <网址>   只读获取网页正文，不生成采集结果",
  "/web-fetch 网址 --max-chars 8000",
  "/sites             查看内置内容适配器",
  "/history           查看最近 Agent 会话",
  "/history <编号>    加载指定历史会话，latest 为最近一次",
  "/memory            查看工具经验（只读）",
  "/memory <工具名>   查看指定工具经验，--all 显示全部",
  "/provider [名称]   打开 Provider 选择列表，或直接指定名称",
  "/details [on|off|show] 展开、收起或重放输出过程（默认展开）",
  "/fold [on|off|编号] 收起或展开任务以及 web-search / web-fetch 输出块",
  "/search <关键词>   调用 web_search",
  "/trace             查看最新 trace 最近 20 行",
  "/session           显示当前或最近一次 Agent 会话路径",
  "/new               开始新对话，清空上下文",
  "/clear             清空当前内容区，历史日志不会删除",
  "/quit              退出",
  "PageUp/PageDown    滚动内容区；鼠标滚轮同样可用",
  "点击输入框右侧 ➤   发送当前输入，等同 Enter",
  "按住鼠标左键拖动   选中文本；右键或 Ctrl+C 复制",
  "拖动选区时滚轮     滚动内容，继续扩大选区",
  "Ctrl+C             有选区时复制；无选区时取消任务或退出",
  "点击底部 /help      打开本帮助页；点击 [返回] 或按 Esc 回到对话",
  "点击 [收起]/[展开]  收起或展开任务及 web-search / web-fetch 结果（同 /fold）",
  "点击顶部 [ 模型 ]   打开列表并点击对应行切换"
];

const COMMANDS = new Set([
  "/help", "/crawl", "/web-fetch", "/sites", "/history", "/memory", "/provider",
  "/details", "/fold", "/search", "/trace", "/session", "/new", "/clear", "/quit"
]);

const ANSI = {
  reset: "\x1b[0m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  bold: "\x1b[1m",
  reverse: "\x1b[7m",
  dim: "\x1b[2m"
};

// Private-use markers carry emphasis through the sanitized text buffer and are
// turned into ANSI codes only at render time; they count as zero width.
const STYLE = {
  accent: "\u{E001}",
  success: "\u{E002}",
  warning: "\u{E003}",
  error: "\u{E004}",
  bold: "\u{E005}",
  dim: "\u{E006}",
  reset: "\u{E00F}"
} as const;

const STYLE_CHARS = new Set<string>(Object.values(STYLE));
const STYLE_ANSI: Record<string, string> = {
  [STYLE.accent]: `${ANSI.bold}${ANSI.cyan}`,
  [STYLE.success]: `${ANSI.bold}${ANSI.green}`,
  [STYLE.warning]: `${ANSI.bold}${ANSI.yellow}`,
  [STYLE.error]: `${ANSI.bold}${ANSI.red}`,
  [STYLE.bold]: ANSI.bold,
  [STYLE.dim]: ANSI.dim,
  [STYLE.reset]: ANSI.reset
};

function styled(text: string, ...styles: string[]): string {
  return `${styles.join("")}${text}${STYLE.reset}`;
}

function renderStyles(value: string): string {
  let result = "";
  let hasStyle = false;
  for (const character of value) {
    const code = STYLE_ANSI[character];
    if (code === undefined) {
      result += character;
    } else {
      result += code;
      hasStyle = true;
    }
  }
  return hasStyle ? `${result}${ANSI.reset}` : result;
}

function formatTokenUsage(usage: TurnTokenUsage): string {
  if (usage.calls === 0) return "0";
  if (usage.totalTokens === 0) return "未提供";
  const format = (value: number): string => value.toLocaleString("zh-CN");
  return `${format(usage.totalTokens)}（输入 ${format(
    usage.promptTokens
  )} / 输出 ${format(usage.completionTokens)}）`;
}

const MAX_LOGICAL_LINES = 20_000;
const MAX_WRAPPED_LINES = 40_000;
const WHEEL_STEP = 3;
const HEADER_ROWS = 2;
const FOOTER_ROWS = 4;
const READY_PREFIX = "哈吉米-Agent 已就绪  ";
const HELP_BUTTON_LABEL = " /help 帮助 ";
const BACK_BUTTON_LABEL = " [返回] ";
const SEND_BUTTON_LABEL = " ➤ ";
const PROVIDER_MENU_FOOTER = " ↑/↓ 或点击选择 · Enter 确认 · Esc 取消 ";
const COPY_NOTICE_MS = 1_600;

interface ScreenPoint {
  column: number;
  row: number;
}

interface FoldBlock {
  collapsedHeader: string;
  header: string;
  headerIndex: number;
  bodyStart: number;
  bodyEnd: number;
  collapsed: boolean;
  hasDetails: boolean;
}

function extractUrl(value: string): string | undefined {
  const embedded = value.match(/https?:\/\/[^\s<>"']+/i)?.[0];
  const candidate =
    embedded ??
    (/^(?:www\.)?[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?::\d+)?(?:\/\S*)?$/i.test(value.trim())
      ? value.trim()
      : undefined);
  return candidate?.replace(/[),.;!?，。；！？）】]+$/u, "");
}

function separator(): string {
  return "─".repeat(Math.max(20, process.stdout.columns ?? 80));
}

function characterWidth(codePoint: number): number {
  if (
    codePoint === 0 ||
    codePoint < 32 ||
    (codePoint >= 0x7f && codePoint < 0xa0) ||
    (codePoint >= 0x300 && codePoint <= 0x36f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    codePoint === 0x200b ||
    codePoint === 0x200c ||
    codePoint === 0x200d ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    (codePoint >= 0xe000 && codePoint <= 0xe00f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) {
    return 0;
  }
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  )
    ? 2
    : 1;
}

function displayWidth(value: string): number {
  return Array.from(value).reduce(
    (width, character) => width + characterWidth(character.codePointAt(0) ?? 0),
    0
  );
}

function truncateToWidth(value: string, width: number, ellipsis = false): string {
  if (displayWidth(value) <= width) return value;
  const target = Math.max(0, width - (ellipsis ? 1 : 0));
  let result = "";
  let used = 0;
  for (const character of value) {
    const next = characterWidth(character.codePointAt(0) ?? 0);
    if (used + next > target) break;
    result += character;
    used += next;
  }
  return ellipsis ? `${result}…` : result;
}

function wrapLine(value: string, width: number): string[] {
  const text = value.replace(/\t/g, "    ");
  if (text.length === 0) return [""];
  if (width <= 0) return [text];
  const rows: string[] = [];
  let current = "";
  let currentWidth = 0;
  for (const character of text) {
    const next = characterWidth(character.codePointAt(0) ?? 0);
    if (currentWidth + next > width && currentWidth > 0) {
      rows.push(current);
      current = "";
      currentWidth = 0;
    }
    if (
      next === 0 &&
      currentWidth === 0 &&
      rows.length > 0 &&
      !STYLE_CHARS.has(character)
    ) {
      rows[rows.length - 1] += character;
      continue;
    }
    current += character;
    currentWidth += next;
  }
  rows.push(current);
  return rows;
}

function sliceByDisplayWidth(
  value: string,
  start: number,
  end: number
): string {
  if (end < start) return "";
  let result = "";
  let column = 0;
  for (const character of value) {
    const width = characterWidth(character.codePointAt(0) ?? 0);
    if (width === 0) {
      if (column > start && column - 1 <= end) result += character;
      continue;
    }
    const characterStart = column;
    const characterEnd = column + width - 1;
    if (characterEnd >= start && characterStart <= end) result += character;
    column += width;
  }
  return result;
}

const ANSI_SEQUENCE_AT =
  /^(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_])/;

function highlightDisplayRange(
  value: string,
  start: number,
  end: number
): string {
  if (end < start) return value;
  let result = "";
  let column = 0;
  let highlighted = false;
  let index = 0;
  while (index < value.length) {
    if (value[index] === "\x1b") {
      const match = ANSI_SEQUENCE_AT.exec(value.slice(index));
      if (match) {
        result += match[0];
        if (highlighted && /^\x1b\[(?:0|27)?m$/.test(match[0])) {
          result += ANSI.reverse;
        }
        index += match[0].length;
        continue;
      }
    }
    const codePoint = value.codePointAt(index) ?? 0;
    const character = String.fromCodePoint(codePoint);
    const width = characterWidth(codePoint);
    if (width === 0) {
      result += character;
      index += character.length;
      continue;
    }
    const characterStart = column;
    const characterEnd = column + width - 1;
    const selected = characterEnd >= start && characterStart <= end;
    if (selected && !highlighted) {
      result += ANSI.reverse;
      highlighted = true;
    } else if (!selected && highlighted) {
      result += "\x1b[27m";
      highlighted = false;
    }
    result += character;
    column += width;
    index += character.length;
  }
  if (highlighted) result += "\x1b[27m";
  return result;
}

export class Tui {
  private sessions: SessionSummary[] = [];
  private closed = false;
  private busy = false;
  private awaitingUrl = false;
  private detailsExpanded = true;
  private lastProcess: string[] = [];
  private providerLabel = "provider: auto";
  private providerOverride = "";
  private readonly providerNames: readonly string[] = ["auto", "bailian", "deepseek", "demo"];
  private providerMenuIndex = -1;
  private providerMenuFirstRow = 0;
  private sessionPath = "";
  private conversation: ChatMessage[] = [];
  private inputChars: string[] = [];
  private cursorIndex = 0;
  private commandHistory: string[] = [];
  private historyIndex = 0;
  private operationAbort?: AbortController;
  private operationStartedAt = 0;
  private operationLabel = "";
  private progressTimer?: NodeJS.Timeout;
  private logicalLines: string[] = [];
  private contentLines: string[] = [];
  private contentLogical: number[] = [];
  private contentRowOffset: number[] = [];
  private foldBlocks: FoldBlock[] = [];
  private streamingFold: FoldBlock | null = null;
  private lastContentStart = 0;
  private wrappedWidth = 0;
  private scrollOffset = 0;
  private helpOpen = false;
  private helpScrollOffset = 0;
  private selectionStart?: ScreenPoint;
  private selectionEnd?: ScreenPoint;
  private selectionVisible = false;
  private selectionPending = false;
  private lastScreenPlain: string[] = [];
  private copyNotice = "";
  private copyNoticeTimer?: NodeJS.Timeout;
  private mouseBuffer = "";
  private fullScreen = false;
  private keyStream?: PassThrough;

  constructor(private readonly runtime: AppRuntime) {}

  async start(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      this.printStaticHelp();
      return;
    }

    await this.refreshSessions();
    this.sessionPath = this.sessions[0]?.path ?? "";
    this.keyStream = new PassThrough();
    readline.emitKeypressEvents(this.keyStream);
    this.keyStream.on("keypress", this.handleKeypress);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", this.handleStdinData);
    process.stdout.on("resize", this.handleResize);

    this.enterFullScreen();
    this.printHeader();
    this.render();
  }

  private printStaticHelp(): void {
    console.log("哈吉米-Agent");
    console.log("请在真实终端中运行：npm start\n");
    console.log(HELP.join("\n"));
  }

  private enterFullScreen(): void {
    if (!process.stdout.isTTY) return;
    this.fullScreen = true;
    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[2J\x1b[H");
    // ?1002 reports drag motion, which the TUI uses for left-button selection.
    process.stdout.write("\x1b[?1002h\x1b[?1006h");
  }

  private leaveFullScreen(): void {
    if (!this.fullScreen) return;
    this.fullScreen = false;
    process.stdout.write(
      "\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?7h\x1b[?25h\x1b[?1049l"
    );
  }

  private print(text = ""): void {
    if (this.closed) return;
    this.appendText(text);
    if (this.streamingFold) {
      this.streamingFold.bodyEnd = this.logicalLines.length;
      if (this.streamingFold.collapsed) this.rewrap(this.terminalWidth());
    }
    this.render();
  }

  private printBlock(text: string): void {
    this.print(text);
  }

  private printBorderedBlock(
    title: string,
    body: readonly string[],
    footer: readonly string[] = []
  ): void {
    const columns = Math.max(20, this.terminalWidth());
    const innerWidth = Math.max(4, columns - 4);
    const label = ` ${title} `;
    const fill = Math.max(
      0,
      columns -
        displayWidth("╭─") -
        displayWidth(label) -
        displayWidth("╮")
    );
    this.print(
      `${STYLE.accent}╭─${STYLE.reset}${label}${STYLE.accent}${"─".repeat(fill)}╮${STYLE.reset}`
    );
    const emit = (line: string): void => {
      for (const wrapped of wrapLine(line, innerWidth)) {
        const padding = " ".repeat(
          Math.max(0, innerWidth - displayWidth(wrapped))
        );
        this.print(
          `${STYLE.accent}│${STYLE.reset} ${wrapped}${padding} ${STYLE.accent}│${STYLE.reset}`
        );
      }
    };
    for (const line of body) emit(line);
    for (const line of footer) emit(line);
    this.print(
      `${STYLE.accent}╰${"─".repeat(columns - 2)}╯${STYLE.reset}`
    );
  }

  private appendText(text: string): void {
    const width = this.terminalWidth();
    if (this.wrappedWidth !== width) this.rewrap(width);
    const rows = text.replace(/\r\n/g, "\n").split("\n");
    const before = this.contentLines.length;
    for (const row of rows) {
      const clean = sanitizeTerminalText(row);
      const logicalIndex = this.logicalLines.length;
      this.logicalLines.push(clean);
      const wrapped = wrapLine(clean, width);
      let rowOffset = 0;
      for (const wrappedRow of wrapped) {
        this.contentLines.push(wrappedRow);
        this.contentLogical.push(logicalIndex);
        this.contentRowOffset.push(rowOffset);
        rowOffset += displayWidth(wrappedRow);
      }
    }
    if (this.logicalLines.length > MAX_LOGICAL_LINES) {
      const removed = this.logicalLines.length - MAX_LOGICAL_LINES;
      this.logicalLines.splice(0, removed);
      this.shiftFolds(removed);
      this.rewrap(width);
    } else if (this.contentLines.length > MAX_WRAPPED_LINES) {
      const removed = this.contentLines.length - MAX_WRAPPED_LINES;
      this.contentLines.splice(0, removed);
      this.contentLogical.splice(0, removed);
      this.contentRowOffset.splice(0, removed);
    }
    const added = Math.max(0, this.contentLines.length - before);
    if (this.scrollOffset > 0) this.scrollOffset += added;
  }

  private shiftFolds(removed: number): void {
    for (const block of this.foldBlocks) {
      block.headerIndex -= removed;
      block.bodyStart -= removed;
      block.bodyEnd -= removed;
    }
    this.foldBlocks = this.foldBlocks.filter(
      (block) => block.headerIndex >= 0 && block.bodyEnd > 0
    );
  }

  private hiddenByFold(logicalIndex: number): boolean {
    return this.foldBlocks.some(
      (block) =>
        block.collapsed &&
        logicalIndex >= block.bodyStart &&
        logicalIndex < block.bodyEnd
    );
  }

  private collapsedHeaderAt(logicalIndex: number): string | undefined {
    return this.foldBlocks.find(
      (block) => block.collapsed && block.headerIndex === logicalIndex
    )?.collapsedHeader;
  }

  private rewrap(width: number): void {
    this.wrappedWidth = width;
    const lines: string[] = [];
    const logical: number[] = [];
    const offsets: number[] = [];
    for (
      let index = 0;
      index < this.logicalLines.length;
      index += 1
    ) {
      if (this.hiddenByFold(index)) continue;
      const text =
        this.collapsedHeaderAt(index) ?? this.logicalLines[index] ?? "";
      const wrapped = wrapLine(text, width);
      let rowOffset = 0;
      for (const row of wrapped) {
        lines.push(row);
        logical.push(index);
        offsets.push(rowOffset);
        rowOffset += displayWidth(row);
      }
    }
    if (lines.length > MAX_WRAPPED_LINES) {
      const removed = lines.length - MAX_WRAPPED_LINES;
      lines.splice(0, removed);
      logical.splice(0, removed);
      offsets.splice(0, removed);
    }
    this.contentLines = lines;
    this.contentLogical = logical;
    this.contentRowOffset = offsets;
  }

  private render(): void {
    if (this.closed || !process.stdout.isTTY) return;
    const columns = this.terminalWidth();
    const rows = this.terminalHeight();
    if (this.wrappedWidth !== columns) this.rewrap(columns);

    const contentHeight = this.contentHeight();
    let body: string[];
    if (this.helpOpen) {
      body = this.helpBody(contentHeight);
    } else if (this.providerMenuIndex >= 0) {
      body = this.providerMenuBody(contentHeight);
    } else {
      const maxOffset = Math.max(0, this.contentLines.length - contentHeight);
      if (this.scrollOffset > maxOffset) this.scrollOffset = maxOffset;
      const start = Math.max(
        0,
        this.contentLines.length - contentHeight - this.scrollOffset
      );
      this.lastContentStart = start;
      body = this.contentLines.slice(start, start + contentHeight);
      while (body.length < contentHeight) body.push("");
    }

    const line = this.helpOpen
      ? this.helpInputLine(columns)
      : this.providerMenuIndex >= 0
        ? this.menuInputLine(columns)
        : this.inputLine(columns);
    const screen = [
      ...this.heroRows(columns),
      this.headerLine(columns),
      `${ANSI.dim}${"─".repeat(columns)}${ANSI.reset}`,
      ...body.map((row) => renderStyles(truncateToWidth(row, columns))),
      this.statusLine(columns),
      this.inputTop(columns),
      line.text,
      this.inputBottom(columns)
    ];
    this.lastScreenPlain = screen.map((row) => sanitizeTerminalText(row));
    const visibleScreen = this.selectionVisible
      ? this.applySelectionHighlight(screen)
      : screen;

    let output = "\x1b[?25l";
    const limit = Math.min(visibleScreen.length, rows);
    for (let index = 0; index < limit; index += 1) {
      output += `\x1b[${index + 1};1H\x1b[2K${visibleScreen[index]}`;
    }
    if (!this.busy && this.providerMenuIndex < 0 && !this.helpOpen) {
      output += `\x1b[${rows - 1};${Math.min(line.cursorColumn, columns)}H\x1b[?25h`;
    }
    process.stdout.write(output);
  }

  private headerLine(columns: number): string {
    const left = "─ 哈吉米-Agent ";
    const button = this.providerButtonText(columns);
    const fill = Math.max(
      0,
      columns - displayWidth(left) - displayWidth(button) - 2
    );
    return `${ANSI.cyan}${left}${ANSI.reset}${ANSI.reverse}${ANSI.cyan}${button}${ANSI.reset}${ANSI.dim} ${"─".repeat(fill)} ${ANSI.reset}`;
  }

  private providerButtonText(columns: number): string {
    const leftWidth = displayWidth("─ 哈吉米-Agent ");
    return truncateToWidth(
      `[ 模型: ${this.providerSummary()} ▾ ]`,
      Math.max(0, columns - leftWidth - 2),
      true
    );
  }

  private headerRow(): number {
    return this.heroRows(this.terminalWidth()).length + 1;
  }

  private onProviderButton(column: number, columns: number): boolean {
    const start = displayWidth("─ 哈吉米-Agent ") + 1;
    const end = start + displayWidth(this.providerButtonText(columns)) - 1;
    return column >= start && column <= end;
  }

  private statusLine(columns: number): string {
    let text: string;
    if (this.helpOpen) {
      text =
        " 帮助 · PageUp/PageDown 或滚轮滚动 · 点击 [返回] 或按 Esc 回到对话";
    } else if (this.providerMenuIndex >= 0) {
      text = " 选择 Provider · ↑/↓ 或点击 · Enter 确认 · Esc 取消";
    } else if (this.busy) {
      const seconds = Math.floor((Date.now() - this.operationStartedAt) / 1000);
      text = ` [进行中] ${this.operationLabel} · ${seconds}s · Ctrl+C 取消`;
    } else if (this.copyNotice) {
      text = ` ${this.copyNotice}`;
    } else if (this.scrollOffset > 0) {
      text = ` 已上滚 ${this.scrollOffset} 行 · PageDown 向下 · 共 ${this.contentLines.length} 行`;
    } else {
      const context =
        this.conversation.length > 0
          ? ` · 上下文 ${this.conversation.length} 条消息`
          : "";
      text = ` 就绪 · PageUp/PageDown 或滚轮查看历史${context}`;
    }
    return `${ANSI.dim}${truncateToWidth(text, columns, true)}${ANSI.reset}`;
  }

  private logoRows(): readonly string[] {
    const minHeight = LOGO_ROWS.length + HEADER_ROWS + FOOTER_ROWS + 2;
    return this.terminalHeight() >= minHeight &&
      this.terminalWidth() >= LOGO_WIDTH + 4
      ? LOGO_ROWS
      : [];
  }

  private introRows(width: number): string[] {
    return [
      `${READY_PREFIX}${this.providerLabel}`,
      "你好，我是哈吉米，可以帮你采集网页、评论和联网检索。"
    ].flatMap((line) => wrapLine(line, width));
  }

  private introBoxRows(width: number): string[] {
    const boxWidth = Math.max(6, width);
    const innerWidth = Math.max(1, boxWidth - 4);
    const border = (content: string): string =>
      `${ANSI.cyan}${content}${ANSI.reset}`;
    const top = border(`╭${"─".repeat(boxWidth - 2)}╮`);
    const bottom = border(`╰${"─".repeat(boxWidth - 2)}╯`);
    const body = this.introRows(innerWidth).map((line) => {
      const padding = " ".repeat(
        Math.max(0, innerWidth - displayWidth(line))
      );
      return `${border("│")} ${line}${padding} ${border("│")}`;
    });
    return [top, ...body, bottom];
  }

  private heroRows(columns: number): readonly string[] {
    const logo = this.logoRows();
    const indent = " ";
    const introOnly = () =>
      this.introBoxRows(columns - displayWidth(indent) * 2).map(
        (row) => `${indent}${row}`
      );
    if (logo.length === 0) return introOnly();
    const gap = "   ";
    const introWidth =
      columns - displayWidth(indent) - LOGO_WIDTH - displayWidth(gap);
    if (introWidth < 16) return introOnly();
    const intro = this.introBoxRows(introWidth);
    const top = Math.max(0, Math.floor((logo.length - intro.length) / 2));
    return logo.map(
      (row, index) => `${indent}${row}${gap}${intro[index - top] ?? ""}`
    );
  }

  private headerRows(): number {
    return this.heroRows(this.terminalWidth()).length + HEADER_ROWS;
  }

  private contentHeight(): number {
    return Math.max(1, this.terminalHeight() - this.headerRows() - FOOTER_ROWS);
  }

  private terminalWidth(): number {
    return Math.max(20, process.stdout.columns ?? 80);
  }

  private terminalHeight(): number {
    return Math.max(8, process.stdout.rows ?? 24);
  }

  private scrollBy(delta: number): void {
    this.resetSelection();
    const maxOffset = Math.max(
      0,
      this.contentLines.length - this.contentHeight()
    );
    this.scrollOffset = Math.max(
      0,
      Math.min(maxOffset, this.scrollOffset + delta)
    );
    this.render();
  }

  private scrollPage(direction: number): void {
    this.scrollBy(direction * Math.max(1, this.contentHeight() - 1));
  }

  private scrollHelp(direction: number): void {
    this.resetSelection();
    const maxOffset = Math.max(
      0,
      this.helpRows().length - this.contentHeight()
    );
    this.helpScrollOffset = Math.max(
      0,
      Math.min(maxOffset, this.helpScrollOffset + direction)
    );
    this.render();
  }

  private openHelp(): void {
    if (this.closed) return;
    this.resetSelection();
    this.providerMenuIndex = -1;
    this.helpOpen = true;
    this.helpScrollOffset = 0;
    this.render();
  }

  private closeHelp(): void {
    if (!this.helpOpen) return;
    this.helpOpen = false;
    this.helpScrollOffset = 0;
    this.resetSelection();
    this.render();
  }

  private clearContent(): void {
    this.logicalLines = [];
    this.contentLines = [];
    this.contentLogical = [];
    this.contentRowOffset = [];
    this.foldBlocks = [];
    this.streamingFold = null;
    this.lastContentStart = 0;
    this.scrollOffset = 0;
    this.render();
  }

  private stopProgress(): void {
    if (this.progressTimer) {
      clearInterval(this.progressTimer);
      this.progressTimer = undefined;
    }
  }

  private inputTop(columns: number): string {
    const prefix = "╭─";
    const label = this.helpOpen ? " 帮助 " : " 输入 ";
    const suffix = "╮";
    const fill = Math.max(
      2,
      columns - displayWidth(prefix) - displayWidth(label) - displayWidth(suffix)
    );
    return `${ANSI.cyan}${prefix}${label}${"─".repeat(fill)}${suffix}${ANSI.reset}`;
  }

  private providerSummary(): string {
    return this.providerLabel === "provider: auto"
      ? "auto"
      : this.providerLabel.replace(/^provider:\s*/, "");
  }

  private inputBottom(columns: number): string {
    const prefix = "╰─";
    const suffix = "╯";
    const info = this.footerInfo(columns);
    const fill = Math.max(
      0,
      columns - displayWidth(prefix) - displayWidth(info) - displayWidth(suffix)
    );
    return `${ANSI.cyan}${prefix}${info}${"─".repeat(fill)}${suffix}${ANSI.reset}`;
  }

  private inputBottomRow(): number {
    return this.headerRows() + this.contentHeight() + FOOTER_ROWS;
  }

  private onFooterAction(column: number, row: number): boolean {
    if (row !== this.inputBottomRow()) return false;
    const info = this.footerInfo(this.terminalWidth());
    if (!info.trim()) return false;
    const start = displayWidth("╰─") + 1;
    const end = start + displayWidth(info) - 1;
    return column >= start && column <= end;
  }

  private onSendButton(column: number, row: number): boolean {
    if (row !== this.inputBottomRow() - 1) return false;
    const columns = this.terminalWidth();
    if (columns < 12) return false;
    const start = columns - displayWidth(SEND_BUTTON_LABEL);
    return column >= start && column <= columns - 1;
  }

  private footerInfo(columns: number): string {
    const label =
      this.providerMenuIndex >= 0
        ? PROVIDER_MENU_FOOTER
        : this.helpOpen
          ? BACK_BUTTON_LABEL
          : HELP_BUTTON_LABEL;
    return displayWidth(label) + 3 <= columns ? label : " ";
  }

  private inputLine(columns: number): {
    text: string;
    cursorColumn: number;
  } {
    const prefix = "│ › ";
    const suffix = "│";
    const available = Math.max(
      4,
      columns -
        displayWidth(prefix) -
        displayWidth(SEND_BUTTON_LABEL) -
        displayWidth(suffix)
    );
    let start = 0;
    while (
      start < this.cursorIndex &&
      displayWidth(this.inputChars.slice(start, this.cursorIndex).join("")) >
        available
    ) {
      start += 1;
    }
    const visible = this.inputChars.slice(start, this.cursorIndex);
    let remaining = available - displayWidth(visible.join(""));
    let end = this.cursorIndex;
    while (end < this.inputChars.length) {
      const nextWidth = characterWidth(
        this.inputChars[end]?.codePointAt(0) ?? 0
      );
      if (nextWidth > remaining) break;
      visible.push(this.inputChars[end]!);
      remaining -= nextWidth;
      end += 1;
    }
    const content = visible.join("");
    const padding = " ".repeat(Math.max(0, remaining));
    const sendButton = this.busy
      ? `${ANSI.dim}${SEND_BUTTON_LABEL}${ANSI.reset}`
      : `${ANSI.reverse}${ANSI.cyan}${SEND_BUTTON_LABEL}${ANSI.reset}`;
    const cursorColumn =
      displayWidth(prefix) +
      displayWidth(this.inputChars.slice(start, this.cursorIndex).join("")) +
      1;
    return {
      text: `${ANSI.cyan}${prefix}${ANSI.reset}${content}${padding}${sendButton}${ANSI.cyan}${suffix}${ANSI.reset}`,
      cursorColumn
    };
  }

  private helpInputLine(columns: number): {
    text: string;
    cursorColumn: number;
  } {
    const available = Math.max(1, columns - 2);
    return {
      text: `${ANSI.cyan}│${" ".repeat(available)}│${ANSI.reset}`,
      cursorColumn: 0
    };
  }

  private helpRows(): string[] {
    const lines = [
      styled("哈吉米-Agent 帮助", STYLE.accent),
      "",
      ...HELP,
      "",
      styled("点击底部 [返回] 或按 Esc 回到对话。", STYLE.dim)
    ];
    const width = this.terminalWidth();
    return lines.flatMap((line) => wrapLine(line, width));
  }

  private helpBody(height: number): string[] {
    const rows = this.helpRows();
    const maxOffset = Math.max(0, rows.length - height);
    this.helpScrollOffset = Math.max(
      0,
      Math.min(maxOffset, this.helpScrollOffset)
    );
    const body = rows.slice(
      this.helpScrollOffset,
      this.helpScrollOffset + height
    );
    while (body.length < height) body.push("");
    return body;
  }

  private applySelectionHighlight(rows: readonly string[]): string[] {
    const start = this.selectionStart;
    const end = this.selectionEnd;
    if (!start || !end) return [...rows];
    const forward =
      start.row < end.row ||
      (start.row === end.row && start.column <= end.column);
    const from = forward ? start : end;
    const to = forward ? end : start;
    const columns = this.terminalWidth();
    return rows.map((row, index) => {
      const rowNumber = index + 1;
      if (rowNumber < from.row || rowNumber > to.row) return row;
      const startColumn =
        rowNumber === from.row ? Math.max(0, from.column - 1) : 0;
      const endColumn =
        rowNumber === to.row
          ? Math.min(columns - 1, to.column - 1)
          : columns - 1;
      return highlightDisplayRange(row, startColumn, endColumn);
    });
  }

  private menuInputLine(columns: number): {
    text: string;
    cursorColumn: number;
  } {
    const prefix = "│ › ";
    const suffix = " │";
    const available = Math.max(
      4,
      columns - displayWidth(prefix) - displayWidth(suffix)
    );
    const hint = truncateToWidth("↑/↓ 或点击选择，Enter 确认，Esc 取消", available);
    const padding = " ".repeat(
      Math.max(0, available - displayWidth(hint))
    );
    return {
      text: `${ANSI.cyan}${prefix}${ANSI.reset}${ANSI.dim}${hint}${ANSI.reset}${padding}${ANSI.cyan}${suffix}${ANSI.reset}`,
      cursorColumn: 0
    };
  }

  private providerMenuBody(height: number): string[] {
    const current = this.providerOverride || "auto";
    const descriptions: Record<string, string> = {
      auto: "按 .env 中的 Key 自动选择",
      bailian: this.hasBailianKey()
        ? "阿里云百炼 · 已配置 Key"
        : "阿里云百炼 · 未配置 Key",
      deepseek: process.env.DEEPSEEK_API_KEY
        ? "DeepSeek · 已配置 Key"
        : "DeepSeek · 未配置 Key",
      demo: "离线演示 · 无需 Key"
    };
    const block = ["", "  选择 LLM Provider", ""];
    const firstProviderRow = block.length;
    for (const [index, name] of this.providerNames.entries()) {
      const marker = index === this.providerMenuIndex ? ">" : " ";
      const active = name === current ? "  ← 当前" : "";
      block.push(
        `  ${marker} [ ${name.padEnd(9)} ] ${descriptions[name] ?? ""}${active}`
      );
    }
    block.push("", "  ↑/↓ 或点击选择 · Enter 确认 · Esc 取消");
    const top = Math.max(0, Math.floor((height - block.length) / 2));
    this.providerMenuFirstRow = this.headerRows() + 1 + top + firstProviderRow;
    const rows = Array.from({ length: top }, () => "");
    rows.push(...block);
    while (rows.length < height) rows.push("");
    return rows.slice(0, height);
  }

  private showInput(): void {
    if (this.closed || this.busy) return;
    this.render();
  }

  private redrawInput(): void {
    if (!this.closed && !this.busy) this.render();
  }

  private readonly handleResize = (): void => {
    this.render();
  };

  private readonly handleStdinData = (chunk: Buffer | string): void => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.mouseBuffer += text;
    let passthrough = "";
    while (this.mouseBuffer.length > 0) {
      const start = this.mouseBuffer.indexOf("\x1b[<");
      if (start === -1) {
        passthrough += this.mouseBuffer;
        this.mouseBuffer = "";
        break;
      }
      passthrough += this.mouseBuffer.slice(0, start);
      const rest = this.mouseBuffer.slice(start);
      const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest);
      if (match) {
        const rawButton = Number(match[1]);
        const button = rawButton & ~(4 | 8 | 16);
        const column = Number(match[2]);
        const row = Number(match[3]);
        const wheel =
          (button & 64) !== 0 && (button & 128) === 0 && (button & 2) === 0
            ? (button & 1) === 0
              ? 1
              : -1
            : 0;
        if (wheel !== 0) {
          this.scrollFromWheel(wheel, { column, row });
        } else if (match[4] === "M" && (button & 32) !== 0) {
          if ((button & 3) === 0) this.updateSelection(column, row);
        } else if (match[4] === "M" && button === 2) {
          if (this.selectionVisible) this.copySelection();
        } else if (match[4] === "M" && button === 0) {
          this.beginSelection(column, row);
        } else if (match[4] === "m" && (button & 3) === 0) {
          this.finishSelection(column, row);
        }
        this.mouseBuffer = rest.slice(match[0].length);
        continue;
      }
      if (/^\x1b\[<\d*(?:;\d*){0,2}[Mm]?$/.test(rest)) {
        this.mouseBuffer = rest;
        break;
      }
      this.mouseBuffer = rest.slice(3);
    }
    if (passthrough) this.keyStream?.write(passthrough);
  };

  private scrollFromWheel(direction: number, point?: ScreenPoint): void {
    if (this.helpOpen) {
      this.scrollHelp(-direction * WHEEL_STEP);
    } else if (point && this.selectionPending) {
      this.scrollSelectionBy(direction * WHEEL_STEP, point);
    } else {
      this.scrollBy(direction * WHEEL_STEP);
    }
  }

  private scrollSelectionBy(delta: number, point: ScreenPoint): void {
    const start = this.selectionStart;
    const end = this.selectionEnd;
    if (!start || !end) return;
    const maxOffset = Math.max(
      0,
      this.contentLines.length - this.contentHeight()
    );
    const before = this.scrollOffset;
    this.scrollOffset = Math.max(
      0,
      Math.min(maxOffset, this.scrollOffset + delta)
    );
    const applied = this.scrollOffset - before;
    const first = this.headerRows() + 1;
    const last = this.headerRows() + this.contentHeight();
    const clampRow = (row: number): number =>
      Math.max(first, Math.min(last, row));
    if (applied !== 0) {
      start.row = clampRow(start.row + applied);
    }
    end.column = Math.max(1, Math.min(this.terminalWidth(), point.column));
    end.row = clampRow(point.row);
    this.selectionVisible = true;
    this.render();
  }

  private beginSelection(column: number, row: number): void {
    const hadSelection = this.selectionVisible;
    this.resetSelection();
    this.selectionStart = { column, row };
    this.selectionEnd = { column, row };
    this.selectionPending = true;
    if (hadSelection) this.render();
  }

  private updateSelection(column: number, row: number): void {
    if (!this.selectionPending || !this.selectionStart) return;
    const end = this.selectionEnd ?? this.selectionStart;
    if (end.column === column && end.row === row) return;
    this.selectionEnd = { column, row };
    this.selectionVisible = true;
    this.render();
  }

  private finishSelection(column: number, row: number): void {
    const start = this.selectionStart;
    if (!this.selectionPending || !start) return;
    this.selectionEnd = { column, row };
    const end = this.selectionEnd;
    const dragged = start.row !== end.row || start.column !== end.column;
    this.selectionPending = false;
    if (dragged) {
      this.selectionVisible = true;
      this.render();
    } else {
      this.resetSelection();
      this.handleClick(start.column, start.row);
    }
  }

  private copySelection(): void {
    const start = this.selectionStart;
    const end = this.selectionEnd;
    if (!start || !end) return;
    const forward =
      start.row < end.row ||
      (start.row === end.row && start.column <= end.column);
    const from = forward ? start : end;
    const to = forward ? end : start;
    const lines: string[] = [];
    for (let row = from.row; row <= to.row; row += 1) {
      const text = this.lastScreenPlain[row - 1] ?? "";
      const startColumn = row === from.row ? from.column - 1 : 0;
      const endColumn =
        row === to.row ? to.column - 1 : this.terminalWidth() - 1;
      lines.push(sliceByDisplayWidth(text, startColumn, endColumn).trimEnd());
    }
    while (lines.length > 0 && lines[0] === "") lines.shift();
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const selected = lines.join("\n");
    this.resetSelection();
    if (!selected.trim()) {
      this.render();
      return;
    }
    const encoded = Buffer.from(selected, "utf8").toString("base64");
    process.stdout.write(`\x1b]52;c;${encoded}\x07`);
    this.showCopyNotice(`已复制 ${Array.from(selected).length} 字符`);
  }

  private showCopyNotice(message: string): void {
    this.copyNotice = message;
    if (this.copyNoticeTimer) clearTimeout(this.copyNoticeTimer);
    this.copyNoticeTimer = setTimeout(() => {
      this.copyNoticeTimer = undefined;
      if (this.closed) return;
      this.copyNotice = "";
      this.render();
    }, COPY_NOTICE_MS);
    this.render();
  }

  private resetSelection(): void {
    this.selectionStart = undefined;
    this.selectionEnd = undefined;
    this.selectionVisible = false;
    this.selectionPending = false;
  }

  private handleClick(column: number, row: number): void {
    if (this.helpOpen) {
      if (this.onFooterAction(column, row)) this.closeHelp();
      return;
    }
    const columns = this.terminalWidth();
    const onButton =
      row === this.headerRow() && this.onProviderButton(column, columns);
    if (this.providerMenuIndex >= 0) {
      if (onButton) {
        this.providerMenuIndex = -1;
        this.render();
        return;
      }
      const index = row - this.providerMenuFirstRow;
      if (index >= 0 && index < this.providerNames.length) {
        this.providerMenuIndex = index;
        this.applyProviderMenu();
      }
      return;
    }
    if (this.onFooterAction(column, row)) {
      this.openHelp();
      return;
    }
    if (onButton && !this.busy) {
      this.openProviderMenu();
      return;
    }
    if (this.onSendButton(column, row)) {
      if (!this.busy) void this.submitInput();
      return;
    }
    this.toggleFoldAtRow(column, row);
  }

  private toggleFoldAtRow(column: number, row: number): boolean {
    const offset = row - this.headerRows() - 1;
    const contentIndex = this.lastContentStart + offset;
    if (offset < 0 || contentIndex >= this.contentLogical.length) return false;
    const logicalIndex = this.contentLogical[contentIndex];
    if (logicalIndex === undefined) return false;
    const block = this.foldBlocks.find(
      (candidate) => candidate.headerIndex === logicalIndex
    );
    if (!block) return false;

    const marker = block.collapsed ? "[展开]" : "[收起]";
    const header = block.collapsed
      ? block.collapsedHeader
      : this.logicalLines[logicalIndex] ?? "";
    const labelIndex = header.indexOf(marker);
    if (labelIndex < 0) return false;
    const labelStart = displayWidth(header.slice(0, labelIndex));
    const labelEnd = labelStart + displayWidth(marker) - 1;

    const rowText = this.contentLines[contentIndex] ?? "";
    const clickX = column - 1;
    if (clickX < 0 || clickX >= displayWidth(rowText)) return false;
    const logicalX = (this.contentRowOffset[contentIndex] ?? 0) + clickX;
    if (logicalX < labelStart || logicalX > labelEnd) return false;

    this.toggleFold(block);
    return true;
  }

  private toggleFold(block: FoldBlock): void {
    block.collapsed = !block.collapsed;
    this.rewrap(this.terminalWidth());
    this.render();
  }

  private readonly handleKeypress = (
    text: string | undefined,
    key: readline.Key
  ): void => {
    if (this.closed) return;
    if (key.ctrl && key.name === "c" && this.selectionVisible) {
      this.copySelection();
      return;
    }
    if (key.ctrl && (key.name === "c" || key.name === "d")) {
      if (this.busy) {
        const signal = this.operationAbort?.signal;
        if (signal && !signal.aborted) {
          this.operationAbort?.abort();
          this.print("[取消] 正在终止当前任务，再按一次 Ctrl+C 强制退出");
          return;
        }
        this.quit(true);
        return;
      }
      this.quit();
      return;
    }
    if (this.selectionVisible || this.selectionPending) {
      this.resetSelection();
      this.render();
    }
    if (this.helpOpen) {
      if (key.name === "escape") {
        this.closeHelp();
        return;
      }
      const page = Math.max(1, this.contentHeight() - 1);
      if (key.name === "pageup") {
        this.scrollHelp(-page);
        return;
      }
      if (key.name === "pagedown") {
        this.scrollHelp(page);
        return;
      }
      if (key.name === "up") {
        this.scrollHelp(-1);
        return;
      }
      if (key.name === "down") {
        this.scrollHelp(1);
        return;
      }
      if (key.name === "home") {
        this.helpScrollOffset = 0;
        this.render();
        return;
      }
      if (key.name === "end") {
        this.helpScrollOffset = Number.MAX_SAFE_INTEGER;
        this.render();
        return;
      }
      return;
    }
    if (this.providerMenuIndex >= 0) {
      if (key.name === "up") {
        this.providerMenuIndex =
          (this.providerMenuIndex - 1 + this.providerNames.length) %
          this.providerNames.length;
        this.render();
        return;
      }
      if (key.name === "down") {
        this.providerMenuIndex =
          (this.providerMenuIndex + 1) % this.providerNames.length;
        this.render();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        this.applyProviderMenu();
        return;
      }
      if (key.name === "escape") {
        this.providerMenuIndex = -1;
        this.render();
      }
      return;
    }
    if (key.name === "pageup") {
      this.scrollPage(1);
      return;
    }
    if (key.name === "pagedown") {
      this.scrollPage(-1);
      return;
    }
    if (this.busy) return;
    if (key.name === "return" || key.name === "enter") {
      void this.submitInput();
      return;
    }
    if (key.name === "escape") {
      this.setInput("");
      return;
    }
    if (key.name === "backspace") {
      if (this.cursorIndex > 0) {
        this.inputChars.splice(this.cursorIndex - 1, 1);
        this.cursorIndex -= 1;
      }
      this.redrawInput();
      return;
    }
    if (key.name === "delete") {
      this.inputChars.splice(this.cursorIndex, 1);
      this.redrawInput();
      return;
    }
    if (key.name === "left") {
      this.cursorIndex = Math.max(0, this.cursorIndex - 1);
      this.redrawInput();
      return;
    }
    if (key.name === "right") {
      this.cursorIndex = Math.min(
        this.inputChars.length,
        this.cursorIndex + 1
      );
      this.redrawInput();
      return;
    }
    if (key.name === "home") {
      this.cursorIndex = 0;
      this.redrawInput();
      return;
    }
    if (key.name === "end") {
      this.cursorIndex = this.inputChars.length;
      this.redrawInput();
      return;
    }
    if (key.name === "up") {
      this.useHistory(-1);
      return;
    }
    if (key.name === "down") {
      this.useHistory(1);
      return;
    }
    if (key.ctrl && key.name === "u") {
      this.setInput("");
      return;
    }
    if (key.ctrl && key.name === "l") {
      this.clearContent();
      return;
    }
    if (text && !key.ctrl && !key.meta && !text.includes("\x1b")) {
      const characters = Array.from(text).filter(
        (character) => character !== "\r" && character !== "\n"
      );
      this.inputChars.splice(this.cursorIndex, 0, ...characters);
      this.cursorIndex += characters.length;
      this.historyIndex = this.commandHistory.length;
      this.redrawInput();
    }
  };

  private setInput(value: string): void {
    this.inputChars = Array.from(value);
    this.cursorIndex = this.inputChars.length;
    this.redrawInput();
  }

  private useHistory(direction: number): void {
    if (this.commandHistory.length === 0) return;
    this.historyIndex = Math.max(
      0,
      Math.min(
        this.commandHistory.length,
        this.historyIndex + direction
      )
    );
    const value =
      this.historyIndex >= this.commandHistory.length
        ? ""
        : this.commandHistory[this.historyIndex] ?? "";
    this.inputChars = Array.from(value);
    this.cursorIndex = this.inputChars.length;
    this.redrawInput();
  }

  private async submitInput(): Promise<void> {
    const value = this.inputChars.join("");
    this.inputChars = [];
    this.cursorIndex = 0;
    this.scrollOffset = 0;
    const input = value.trim();
    if (input && this.commandHistory.at(-1) !== input) {
      this.commandHistory.push(input);
    }
    this.historyIndex = this.commandHistory.length;
    await this.handleLine(input);
  }

  private printHeader(): void {
    if (this.sessions[0]) {
      const recent = this.sessions[0];
      const time = new Date(recent.createdAt || recent.updatedAt).toLocaleString(
        "zh-CN"
      );
      this.print(`最近会话: ${time} · ${recent.input || "(无输入摘要)"}`);
    } else {
      this.print("暂无历史 Agent 会话。");
    }
    this.print("输入 /help 查看命令与操作说明。");
    this.print(separator());
  }

  private async refreshSessions(): Promise<void> {
    this.sessions = await this.runtime.listSessions(20);
  }

  private prompt(): void {
    this.showInput();
  }

  private beginOperation(label: string): void {
    this.busy = true;
    this.operationAbort = new AbortController();
    this.operationStartedAt = Date.now();
    this.operationLabel = label;
    this.print("");
    const title = styled(`[任务] ${label}`, STYLE.accent);
    const headerIndex = this.logicalLines.length;
    this.print(`${styled("▼", STYLE.success)} ${title}`);
    const block: FoldBlock = {
      collapsedHeader: `${styled("▶", STYLE.success)} ${title}  ${styled("[展开]", STYLE.bold)}`,
      header: `${styled("▼", STYLE.success)} ${title}  ${styled("[收起]", STYLE.bold)}`,
      headerIndex,
      bodyStart: headerIndex + 1,
      bodyEnd: this.logicalLines.length,
      collapsed: false,
      hasDetails: false
    };
    this.streamingFold = block;
    this.progressTimer = setInterval(() => this.render(), 1000);
  }

  private finishOperation(): void {
    this.endStreamingFold();
    this.stopProgress();
    this.busy = false;
    this.operationAbort = undefined;
    this.operationStartedAt = 0;
    this.operationLabel = "";
    if (!this.closed) {
      this.prompt();
    }
  }

  private operationCancelled(): boolean {
    return this.operationAbort?.signal.aborted ?? false;
  }

  private printOperationError(
    cancelled: string,
    failurePrefix: string,
    error: unknown
  ): void {
    if (this.operationCancelled()) {
      this.print(styled(cancelled, STYLE.warning));
    } else {
      this.print(
        styled(
          `${failurePrefix}: ${error instanceof Error ? error.message : String(error)}`,
          STYLE.error
        )
      );
    }
  }

  private endStreamingFold(): void {
    if (!this.streamingFold) return;
    this.streamingFold.bodyEnd = this.logicalLines.length;
    this.streamingFold = null;
  }

  private recordProcess(line: string): void {
    this.lastProcess.push(line);
    const block = this.streamingFold;
    const revealed = Boolean(block && !block.hasDetails);
    if (block && !block.hasDetails) {
      block.hasDetails = true;
      this.logicalLines[block.headerIndex] = block.header;
      this.foldBlocks.push(block);
      this.rewrap(this.terminalWidth());
    }
    if (this.detailsExpanded) {
      this.print(`  ${line}`);
    } else if (revealed) {
      this.render();
    }
  }

  private printProcessSummary(): void {
    if (this.lastProcess.length === 0) return;
    if (this.detailsExpanded) {
      this.print(`[过程] 已显示 ${this.lastProcess.length} 条，输入 /details 收起`);
    } else {
      this.print(
        `[过程] 已收起 ${this.lastProcess.length} 条，输入 /details show 查看`
      );
    }
  }

  private async handleLine(value: string): Promise<void> {
    const input = value.trim();
    if (!input) {
      this.prompt();
      return;
    }
    if (this.awaitingUrl && !input.startsWith("/")) {
      this.awaitingUrl = false;
      await this.runUrlCrawl(input);
      return;
    }
    if (input.startsWith("/")) {
      this.awaitingUrl = false;
      await this.runCommand(input);
      return;
    }
    const url = extractUrl(input);
    if (url) {
      await this.runUrlCrawl(url);
      return;
    }
    await this.runAgent(input);
  }

  private async runCommand(commandLine: string): Promise<void> {
    const [command, ...rest] = commandLine.split(/\s+/);
    const argument = rest.join(" ").trim();
    if (!COMMANDS.has(command!)) {
      this.print(styled(`未知命令: ${command}`, STYLE.warning));
      this.print(HELP.join("\n"));
      this.prompt();
      return;
    }
    if (command === "/quit") {
      this.quit();
      return;
    }
    if (command === "/help") {
      this.openHelp();
      return;
    }
    if (command === "/clear") {
      this.clearContent();
      this.print("当前内容区已清空；历史日志不会删除。");
      this.prompt();
      return;
    }
    if (command === "/details") {
      this.changeDetails(argument);
      this.prompt();
      return;
    }
    if (command === "/fold") {
      this.changeFold(argument);
      this.prompt();
      return;
    }
    if (command === "/provider") {
      this.changeProvider(argument);
      this.prompt();
      return;
    }
    if (command === "/session") {
      this.print(this.sessionPath || "尚未运行或加载 Agent 会话");
      this.prompt();
      return;
    }
    if (command === "/new") {
      this.conversation = [];
      this.print("已清空对话上下文，下一条任务将作为新对话开始。");
      this.prompt();
      return;
    }
    if (command === "/trace") {
      await this.printTrace();
      this.prompt();
      return;
    }
    if (command === "/sites") {
      this.printSites();
      this.prompt();
      return;
    }
    if (command === "/history") {
      await this.runHistory(argument);
      this.prompt();
      return;
    }
    if (command === "/memory") {
      await this.runMemory(argument);
      this.prompt();
      return;
    }
    if (command === "/search") {
      if (!argument) {
        this.print("用法: /search <关键词>");
        this.prompt();
        return;
      }
      await this.runWebSearch(argument);
      return;
    }
    if (command === "/crawl") {
      const url = extractUrl(argument);
      const pagesMatch = argument.match(/--pages(?:=|\s+)(\d+)/);
      const pages = pagesMatch ? Number(pagesMatch[1]) : undefined;
      const compact = /(?:^|\s)--compact(?:\s|$)/.test(argument);
      const withoutFlags = argument
        .replace(/--pages(?:=|\s+)\d+/g, "")
        .replace(/(?:^|\s)--compact(?=\s|$)/g, "")
        .trim();
      if (!argument || !withoutFlags) {
        this.awaitingUrl = true;
        this.print("请粘贴要抓取的 HTTP/HTTPS 网址。");
      } else if (!url) {
        this.print(`网址格式无效: ${argument}`);
      } else {
        await this.runUrlCrawl(url, pages, compact);
        return;
      }
      this.prompt();
      return;
    }
    if (command === "/web-fetch") {
      const url = extractUrl(argument);
      const maxCharsMatch = argument.match(/--max-chars(?:=|\s+)(\d+)/);
      const maxChars = maxCharsMatch ? Number(maxCharsMatch[1]) : 40_000;
      if (!url) {
        this.print("用法: /web-fetch <网址> [--max-chars 8000]");
        this.prompt();
      } else {
        await this.runWebFetch(url, maxChars);
      }
      return;
    }
  }

  private changeFold(argument: string): void {
    if (this.foldBlocks.length === 0) {
      this.print("[折叠] 暂无可折叠输出；运行 /search、/web-fetch 或 Agent 任务后会生成。");
      return;
    }
    const action = argument.toLowerCase();
    if (/^\d+$/.test(action)) {
      const index = Number(action) - 1;
      const block = this.foldBlocks[index];
      if (!block) {
        this.print(
          `[折叠] 编号超出范围：${action}（共 ${this.foldBlocks.length} 块）`
        );
        return;
      }
      this.toggleFold(block);
      this.print(`[折叠] 第 ${index + 1} 块已${block.collapsed ? "收起" : "展开"}`);
      return;
    }
    let collapse: boolean;
    if (!action) {
      collapse = this.foldBlocks.some((block) => !block.collapsed);
    } else if (action === "off" || action === "collapse" || action === "hide") {
      collapse = true;
    } else if (action === "on" || action === "expand" || action === "show") {
      collapse = false;
    } else {
      this.print("用法: /fold [on|off|编号]");
      return;
    }
    this.foldBlocks.forEach((block) => {
      block.collapsed = collapse;
    });
    this.rewrap(this.terminalWidth());
    this.print(
      `[折叠] 已${collapse ? "收起" : "展开"}全部 ${this.foldBlocks.length} 个输出块`
    );
  }

  private printFoldBlock(
    expandedHeader: string,
    collapsedHeader: string,
    body: string[]
  ): void {
    const headerIndex = this.logicalLines.length;
    this.print(expandedHeader);
    if (body.length > 0) this.print(body.join("\n"));
    this.foldBlocks.push({
      collapsedHeader,
      header: expandedHeader,
      headerIndex,
      bodyStart: headerIndex + 1,
      bodyEnd: this.logicalLines.length,
      collapsed: false,
      hasDetails: true
    });
    this.render();
  }

  private changeDetails(argument: string): void {
    const action = argument.toLowerCase();
    if (action === "show") {
      this.print(
        this.lastProcess.length > 0
          ? "[过程] 最近一次输出过程:"
          : "[过程] 暂无输出过程"
      );
      if (this.lastProcess.length > 0) {
        this.printBlock(this.lastProcess.map((line) => `  ${line}`).join("\n"));
      }
      return;
    }
    if (action === "on") {
      this.detailsExpanded = true;
    } else if (action === "off") {
      this.detailsExpanded = false;
    } else if (!action) {
      this.detailsExpanded = !this.detailsExpanded;
    } else {
      this.print("用法: /details [on|off|show]");
      return;
    }
    this.print(
      `[过程] ${this.detailsExpanded ? "已展开，后续工具步骤会显示" : "已收起，后续只显示结果"}`
    );
  }

  private changeProvider(argument: string): void {
    const name = argument.toLowerCase();
    if (!name) {
      this.openProviderMenu();
      return;
    }
    if (!this.providerNames.includes(name)) {
      this.print(styled(`未知 Provider: ${argument}`, STYLE.warning));
      this.print("可选: auto、bailian、deepseek、demo");
      return;
    }
    this.setProvider(name);
  }

  private openProviderMenu(): void {
    const current = this.providerOverride || "auto";
    const index = this.providerNames.indexOf(current);
    this.providerMenuIndex = index >= 0 ? index : 0;
    this.render();
  }

  private applyProviderMenu(): void {
    const name = this.providerNames[this.providerMenuIndex] ?? "auto";
    this.providerMenuIndex = -1;
    this.setProvider(name);
    this.render();
  }

  private setProvider(name: string): void {
    if (name === "auto") {
      this.providerOverride = "";
      this.providerLabel = "provider: auto";
      this.print(
        styled(
          "已恢复自动选择：优先 DeepSeek，其次百炼，最后 demo。",
          STYLE.success
        )
      );
      return;
    }
    const missing =
      name === "bailian" && !this.hasBailianKey()
        ? "DASHSCOPE_API_KEY / BAILIAN_API_KEY"
        : name === "deepseek" && !process.env.DEEPSEEK_API_KEY
          ? "DEEPSEEK_API_KEY"
          : "";
    this.providerOverride = name;
    this.providerLabel = `provider: ${name}`;
    this.print(styled(`已切换 Provider: ${name}，下一条自然语言任务生效。`, STYLE.success));
    if (missing) {
      this.print(
        styled(
          `提示: 未检测到 ${missing}，运行任务时会失败，可用 /provider auto 恢复自动选择。`,
          STYLE.warning
        )
      );
    }
  }

  private hasBailianKey(): boolean {
    return Boolean(process.env.DASHSCOPE_API_KEY ?? process.env.BAILIAN_API_KEY);
  }

  private printSites(): void {
    this.print(
      [
        "内置来源:",
        "  jd-product-comments   京东商品评论（Chromium）",
        "  douyin-video-comments 抖音视频评论（Chromium + 登录状态）",
        "  movie-review-page     Letterboxd / IMDb / Rotten Tomatoes 评论页",
        "  generic-web-page      普通 HTML 页面（JSON）"
      ].join("\n")
    );
  }

  private async printTrace(): Promise<void> {
    const latest = await this.runtime.latestTrace(20);
    if (!latest) {
      this.print("暂无 trace 文件");
      return;
    }
    this.print(`文件: ${latest.file}`);
    this.printBlock(latest.lines.join("\n"));
  }

  private async runMemory(argument: string): Promise<void> {
    const parts = argument.split(/\s+/).filter(Boolean);
    const filter = parts.find((part) => !part.startsWith("--")) ?? "";
    try {
      const snapshot = await this.runtime.toolMemorySnapshot();
      this.print(
        formatToolMemorySnapshot(snapshot, filter, {
          all: parts.includes("--all")
        }).join("\n")
      );
    } catch (error) {
      this.print(
        styled(
          `[记忆] 读取失败: ${
            error instanceof Error ? error.message : String(error)
          }`,
          STYLE.error
        )
      );
    }
  }

  private async runHistory(argument: string): Promise<void> {
    await this.refreshSessions();
    if (this.sessions.length === 0) {
      this.print("暂无历史 Agent 会话");
      return;
    }
    if (!argument) {
      this.print("历史会话:");
      this.sessions.forEach((session, index) => {
        const time = new Date(session.updatedAt).toLocaleString("zh-CN");
        const input = session.input || "(无输入摘要)";
        this.print(`${index + 1}. ${time} · ${input.slice(0, 100)}`);
      });
      this.print("输入 /history <编号> 加载记录，latest 加载最近一次。");
      return;
    }
    const selected =
      argument === "latest"
        ? this.sessions[0]
        : /^\d+$/.test(argument)
          ? this.sessions[Number(argument) - 1]
          : this.sessions.find(
              (session) =>
                session.id === argument || session.id.startsWith(argument)
            );
    if (!selected) {
      this.print(`未找到历史会话: ${argument}`);
      return;
    }
    const loaded = await this.runtime.loadSession(
      selected.id,
      this.detailsExpanded
    );
    if (!loaded) {
      this.print(`读取历史会话失败: ${argument}`);
      return;
    }
    this.sessionPath = loaded.summary.path;
    this.print(separator());
    this.print(`历史会话 ${loaded.summary.id}`);
    this.print(`时间: ${new Date(loaded.summary.updatedAt).toLocaleString("zh-CN")}`);
    this.print(`文件: ${loaded.summary.path}`);
    this.print(
      `过程: ${this.detailsExpanded ? "已展开" : "已收起"} · 输入 /details 切换`
    );
    this.print(separator());
    this.printBlock(loaded.lines.join("\n"));
    this.print(separator());
  }

  private async runUrlCrawl(
    url: string,
    pages?: number,
    compact = false
  ): Promise<void> {
    this.beginOperation(`抓取网址 ${url}`);
    this.lastProcess = [];
    try {
      const result = await this.runtime.crawlUrl(
        url,
        (progress) => this.recordProcess(progress),
        { pages, compact },
        this.operationAbort?.signal
      );
      this.printProcessSummary();
      this.endStreamingFold();
      this.print("");
      this.print(`来源: ${result.sourceName} (${result.kind})`);
      if (result.title) this.print(`标题: ${result.title}`);
      this.print(styled(`记录数: ${result.rowCount}`, STYLE.bold));
      this.print(styled(`输出: ${result.outputPath}`, STYLE.accent));
      if (result.preview) {
        this.print(`预览: ${result.preview}`);
      }
      this.print(styled("抓取完成", STYLE.success));
    } catch (error) {
      this.printOperationError("抓取已取消", "抓取失败", error);
    } finally {
      this.finishOperation();
    }
  }

  private async runWebFetch(url: string, maxChars: number): Promise<void> {
    this.beginOperation(`web-fetch ${url}`);
    this.lastProcess = [];
    try {
      const result = await this.runtime.webFetch(
        url,
        maxChars,
        (progress) => this.recordProcess(progress),
        this.operationAbort?.signal
      );
      this.printProcessSummary();
      this.endStreamingFold();
      this.print("");
      const body: string[] = [
        styled(`URL: ${result.finalUrl}`, STYLE.bold),
        `状态: ${result.status}`,
        `类型: ${result.contentType || "unknown"}`
      ];
      if (result.title) body.push(`标题: ${result.title}`);
      if (result.description) body.push(`摘要: ${result.description}`);
      if (result.language) body.push(`语言: ${result.language}`);
      body.push(
        `长度: ${result.contentLength}${result.truncated ? "（已截断）" : ""}`
      );
      body.push(`图片: ${result.images.length}`);
      for (const image of result.images.slice(0, 20)) {
        body.push(`- ${image.url}${image.alt ? ` (${image.alt})` : ""}`);
      }
      if (result.images.length > 20) {
        body.push(`... 还有 ${result.images.length - 20} 张`);
      }
      body.push("");
      body.push(styled("正文:", STYLE.accent));
      body.push(result.content || "(无正文)");
      const label = styled(`[web-fetch] ${result.finalUrl}`, STYLE.accent);
      const summary = `${result.contentLength} 字符`;
      this.printFoldBlock(
        `${styled("▼", STYLE.success)} ${label} · ${summary}  ${styled("[收起]", STYLE.bold)}`,
        `${styled("▶", STYLE.success)} ${label} · ${summary}  ${styled("[展开]", STYLE.bold)}`,
        body
      );
    } catch (error) {
      this.printOperationError("web-fetch 已取消", "web-fetch 失败", error);
    } finally {
      this.finishOperation();
    }
  }

  private async runAgent(task: string): Promise<void> {
    this.beginOperation(`哈吉米: ${task}`);
    this.lastProcess = [];
    try {
      const result = await this.runtime.runAgent(
        task,
        (trace) => {
          this.recordProcess(trace);
        },
        this.operationAbort?.signal,
        this.conversation,
        this.providerOverride ? { provider: this.providerOverride } : {}
      );
      this.conversation = result.messages;
      this.providerLabel = `${result.provider}/${result.model}`;
      this.sessionPath = result.sessionPath;
      this.printProcessSummary();
      this.endStreamingFold();
      this.print("");
      this.printBorderedBlock(
        styled("● 哈吉米 回复", STYLE.success),
        result.output.replace(/\r\n/g, "\n").split("\n"),
        [
          "",
          styled(
            `本轮完成 · ${result.steps} steps · tokens ${formatTokenUsage(result.usage)} · 上下文 ${this.conversation.length} 条消息 · ${result.provider}/${result.model}`,
            STYLE.dim
          ),
          `会话: ${result.sessionPath}`
        ]
      );
      this.print("");
    } catch (error) {
      this.printOperationError("哈吉米 已取消", "哈吉米 失败", error);
    } finally {
      this.finishOperation();
    }
  }

  private async runWebSearch(query: string): Promise<void> {
    this.beginOperation(`搜索 ${query}`);
    this.lastProcess = [];
    try {
      const { response, trace } = await this.runtime.searchWeb(
        query,
        3,
        this.operationAbort?.signal
      );
      for (const row of trace.slice(0, 3)) this.recordProcess(row);
      this.printProcessSummary();
      this.endStreamingFold();
      this.print("");
      const body: string[] = [];
      if (response.answer) body.push(`回答: ${response.answer}`);
      response.results.forEach((result, index) => {
        body.push(`${index + 1}. ${styled(result.title, STYLE.bold)}`);
        body.push(`   ${result.url}`);
        if (result.snippet) body.push(`   ${result.snippet}`);
      });
      const label = styled(
        `[web-search] ${response.provider} · ${response.query}`,
        STYLE.accent
      );
      const summary = `${response.results.length} 条结果`;
      this.printFoldBlock(
        `${styled("▼", STYLE.success)} ${label} · ${summary}  ${styled("[收起]", STYLE.bold)}`,
        `${styled("▶", STYLE.success)} ${label} · ${summary}  ${styled("[展开]", STYLE.bold)}`,
        body
      );
      this.print(
        styled(`搜索完成: ${response.results.length} 条结果`, STYLE.success)
      );
    } catch (error) {
      this.printOperationError("搜索已取消", "搜索失败", error);
    } finally {
      this.finishOperation();
    }
  }

  private quit(force = false): void {
    if (this.closed) return;
    this.closed = true;
    this.stopProgress();
    if (this.copyNoticeTimer) {
      clearTimeout(this.copyNoticeTimer);
      this.copyNoticeTimer = undefined;
    }
    this.operationAbort?.abort();
    process.stdin.off("data", this.handleStdinData);
    process.stdout.off("resize", this.handleResize);
    this.keyStream?.off("keypress", this.handleKeypress);
    this.keyStream?.destroy();
    this.leaveFullScreen();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
      process.stdin.pause();
    }
    if (force) {
      process.exit(0);
    }
    process.exitCode = 0;
  }
}
