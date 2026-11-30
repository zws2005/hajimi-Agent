import readline from "node:readline";
import { sanitizeTerminalText } from "../../normalize";
import type { AppRuntime, SessionSummary } from "../runtime";
import type { ChatMessage } from "../../core/llm";

const HELP = [
  "/help              显示帮助",
  "/crawl [网址]      抓取网页、商品评论、视频评论或电影评论",
  "/crawl 网址 --pages 5  指定评论加载批次数",
  "/web-fetch <网址>   只读获取网页正文，不生成采集结果",
  "/web-fetch 网址 --max-chars 8000",
  "/sites             查看内置内容适配器",
  "/history           查看最近 Agent 会话",
  "/history <编号>    加载指定历史会话，latest 为最近一次",
  "/details [on|off|show] 展开、收起或重放输出过程",
  "/search <关键词>   调用 web_search",
  "/trace             查看最新 trace 最近 20 行",
  "/session           显示当前或最近一次 Agent 会话路径",
  "/new               开始新对话，清空上下文",
  "/clear             清空当前终端屏幕，历史日志不会删除",
  "/quit              退出"
];

const COMMANDS = new Set([
  "/help", "/crawl", "/web-fetch", "/sites", "/history", "/details", "/search",
  "/trace", "/session", "/new", "/clear", "/quit"
]);

const ANSI = {
  reset: "\x1b[0m",
  cyan: "\x1b[36m",
  dim: "\x1b[2m"
};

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
  return "─".repeat(Math.max(40, Math.min(process.stdout.columns ?? 80, 100)));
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

export class Tui {
  private sessions: SessionSummary[] = [];
  private closed = false;
  private busy = false;
  private awaitingUrl = false;
  private detailsExpanded = true;
  private lastProcess: string[] = [];
  private providerLabel = "provider: auto";
  private sessionPath = "";
  private conversation: ChatMessage[] = [];
  private inputChars: string[] = [];
  private cursorIndex = 0;
  private commandHistory: string[] = [];
  private historyIndex = 0;
  private inputFrameVisible = false;
  private operationAbort?: AbortController;
  private operationStartedAt = 0;
  private operationLabel = "";
  private progressTimer?: NodeJS.Timeout;
  private progressVisible = false;

  constructor(private readonly runtime: AppRuntime) {}

  async start(): Promise<void> {
    if (!process.stdin.isTTY) {
      this.printStaticHelp();
      return;
    }

    await this.refreshSessions();
    this.sessionPath = this.sessions[0]?.path ?? "";
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("keypress", this.handleKeypress);
    process.stdout.on("resize", this.handleResize);

    this.printHeader();
    this.showInput();
  }

  private printStaticHelp(): void {
    console.log("zws-Agent");
    console.log("请在真实终端中运行：npm start\n");
    console.log(HELP.join("\n"));
  }

  private print(text = ""): void {
    if (this.closed) return;
    this.clearProgress();
    process.stdout.write(`${sanitizeTerminalText(text)}\n`);
    if (this.busy) this.renderProgress();
  }

  private renderProgress(): void {
    if (this.closed || !this.busy) return;
    const seconds = Math.floor((Date.now() - this.operationStartedAt) / 1000);
    const width = this.terminalWidth();
    const chars = Array.from(
      `[进行中] ${this.operationLabel} · ${seconds}s · Ctrl+C 取消`
    );
    let truncated = false;
    while (chars.length > 0 && displayWidth(`${chars.join("")}…`) > width) {
      chars.pop();
      truncated = true;
    }
    const text = `${chars.join("")}${truncated ? "…" : ""}`;
    process.stdout.write(
      `\r\x1b[K${ANSI.dim}${sanitizeTerminalText(text)}${ANSI.reset}`
    );
    this.progressVisible = true;
  }

  private clearProgress(): void {
    if (!this.progressVisible) return;
    process.stdout.write("\r\x1b[K");
    this.progressVisible = false;
  }

  private stopProgress(): void {
    if (this.progressTimer) {
      clearInterval(this.progressTimer);
      this.progressTimer = undefined;
    }
    this.clearProgress();
  }

  private terminalWidth(): number {
    return Math.max(30, Math.min((process.stdout.columns ?? 80) - 1, 100));
  }

  private inputTop(): string {
    const width = this.terminalWidth();
    const prefix = "╭─";
    const label = " 输入 ";
    const suffix = "╮";
    const fill = Math.max(
      2,
      width - displayWidth(prefix) - displayWidth(label) - displayWidth(suffix)
    );
    return `${ANSI.cyan}${prefix}${label}${"─".repeat(fill)}${suffix}${ANSI.reset}`;
  }

  private providerSummary(): string {
    return this.providerLabel === "provider: auto"
      ? "auto"
      : this.providerLabel.replace(/^provider:\s*/, "");
  }

  private inputBottom(): string {
    const prefix = "╰─";
    const suffix = "╯";
    const width = this.terminalWidth();
    const details = this.detailsExpanded ? "展开" : "收起";
    const provider = this.providerSummary();
    const info =
      [
        ` Enter 发送 · /help 帮助 · 过程:${details} · ${provider} `,
        ` Enter 发送 · /help · 过程:${details} · ${provider} `,
        ` Enter 发送 · 过程:${details} `,
        " Enter "
      ].find((candidate) => displayWidth(candidate) + 3 <= width) ?? " ";
    const fill = Math.max(
      0,
      width -
        displayWidth(prefix) -
        displayWidth(info) -
        displayWidth(suffix)
    );
    return `${ANSI.dim}${prefix}${info}${"─".repeat(fill)}${suffix}${ANSI.reset}`;
  }

  private inputLine(): { text: string; cursorDistanceFromEnd: number } {
    const width = this.terminalWidth();
    const prefix = "│ › ";
    const suffix = " │";
    const available = Math.max(
      4,
      width - displayWidth(prefix) - displayWidth(suffix)
    );
    let start = 0;
    while (
      start < this.cursorIndex &&
      displayWidth(this.inputChars.slice(start, this.cursorIndex).join("")) >
        available
    ) {
      start += 1;
    }
    let visible = this.inputChars.slice(start, this.cursorIndex);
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
    const distance =
      displayWidth(this.inputChars.slice(this.cursorIndex, end).join("")) +
      padding.length +
      displayWidth(suffix);
    return {
      text: `${ANSI.cyan}${prefix}${ANSI.reset}${content}${padding}${ANSI.cyan}${suffix}${ANSI.reset}`,
      cursorDistanceFromEnd: distance
    };
  }

  private clearInputFrame(): void {
    if (!this.inputFrameVisible) return;
    process.stdout.write("\r\x1b[1A\x1b[J");
    this.inputFrameVisible = false;
  }

  private drawInputFrame(final = false): void {
    this.clearInputFrame();
    const line = this.inputLine();
    const top = this.inputTop();
    const bottom = this.inputBottom();
    if (final) {
      process.stdout.write(`${top}\n${line.text}\n${bottom}\n`);
      return;
    }
    process.stdout.write(`${top}\n${line.text}\x1b[s\n${bottom}\x1b[u`);
    if (line.cursorDistanceFromEnd > 0) {
      process.stdout.write(`\x1b[${line.cursorDistanceFromEnd}D`);
    }
    this.inputFrameVisible = true;
  }

  private showInput(): void {
    if (this.closed || this.busy) return;
    this.drawInputFrame();
  }

  private redrawInput(): void {
    if (!this.closed && !this.busy) this.drawInputFrame();
  }

  private readonly handleResize = (): void => {
    this.redrawInput();
  };

  private readonly handleKeypress = (
    text: string | undefined,
    key: readline.Key
  ): void => {
    if (this.closed) return;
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
      process.stdout.write("\x1b[2J\x1b[H");
      this.inputFrameVisible = false;
      this.redrawInput();
      return;
    }
    if (text && !key.ctrl && !key.meta) {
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
    this.drawInputFrame(true);
    this.inputFrameVisible = false;
    this.inputChars = [];
    this.cursorIndex = 0;
    const input = value.trim();
    if (input && this.commandHistory.at(-1) !== input) {
      this.commandHistory.push(input);
    }
    this.historyIndex = this.commandHistory.length;
    await this.handleLine(input);
  }

  private printBlock(text: string): void {
    const rows = text.replace(/\r\n/g, "\n").split("\n");
    for (const row of rows) this.print(row);
  }

  private printHeader(): void {
    this.print(`zws-Agent  ${this.providerLabel}`);
    this.print("普通终端滚动模式：鼠标滚轮、滚动条和终端快捷键均可自由查看输出。");
    this.print("输出过程默认展开；输入 /details 可收起或重新展开。");
    this.print(separator());
    if (this.sessions[0]) {
      const recent = this.sessions[0];
      const time = new Date(recent.createdAt || recent.updatedAt).toLocaleString(
        "zh-CN"
      );
      this.print(`最近会话: ${time} · ${recent.input || "(无输入摘要)"}`);
      this.print("输入 /history 查看列表，或 /history 1 加载最近记录。");
    } else {
      this.print("暂无历史 Agent 会话。");
    }
    this.print("输入 /help 查看命令。");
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
    this.print(`[任务] ${label}`);
    this.progressTimer = setInterval(() => this.renderProgress(), 1000);
  }

  private finishOperation(): void {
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
      this.print(cancelled);
    } else {
      this.print(
        `${failurePrefix}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private recordProcess(line: string): void {
    this.lastProcess.push(line);
    if (this.detailsExpanded) this.print(`  ${line}`);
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
      this.print(`未知命令: ${command}`);
      this.print(HELP.join("\n"));
      this.prompt();
      return;
    }
    if (command === "/quit") {
      this.quit();
      return;
    }
    if (command === "/help") {
      this.print(HELP.join("\n"));
      this.print(
        `输出过程: ${this.detailsExpanded ? "展开" : "收起"} · 可用 /details 切换`
      );
      this.prompt();
      return;
    }
    if (command === "/clear") {
      process.stdout.write("\x1b[2J\x1b[H");
      this.print("当前屏幕已清空；历史日志和终端滚动缓冲区不会被删除。");
      this.prompt();
      return;
    }
    if (command === "/details") {
      this.changeDetails(argument);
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
      const withoutFlags = argument.replace(/--pages(?:=|\s+)\d+/g, "").trim();
      if (!argument || !withoutFlags) {
        this.awaitingUrl = true;
        this.print("请粘贴要抓取的 HTTP/HTTPS 网址。");
      } else if (!url) {
        this.print(`网址格式无效: ${argument}`);
      } else {
        await this.runUrlCrawl(url, pages);
        return;
      }
      this.prompt();
      return;
    }
    if (command === "/web-fetch") {
      const url = extractUrl(argument);
      const maxCharsMatch = argument.match(/--max-chars(?:=|\s+)(\d+)/);
      const maxChars = maxCharsMatch ? Number(maxCharsMatch[1]) : 20_000;
      if (!url) {
        this.print("用法: /web-fetch <网址> [--max-chars 8000]");
        this.prompt();
      } else {
        await this.runWebFetch(url, maxChars);
      }
      return;
    }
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

  private async runUrlCrawl(url: string, pages?: number): Promise<void> {
    this.beginOperation(`抓取网址 ${url}`);
    this.lastProcess = [];
    try {
      const result = await this.runtime.crawlUrl(
        url,
        (progress) => this.recordProcess(progress),
        { pages },
        this.operationAbort?.signal
      );
      this.printProcessSummary();
      this.print("");
      this.print(`来源: ${result.sourceName} (${result.kind})`);
      if (result.title) this.print(`标题: ${result.title}`);
      this.print(`记录数: ${result.rowCount}`);
      this.print(`输出: ${result.outputPath}`);
      if (result.preview) {
        this.print(`预览: ${result.preview}`);
      }
      this.print("抓取完成");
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
      this.print("");
      this.print(`URL: ${result.finalUrl}`);
      this.print(`状态: ${result.status}`);
      this.print(`类型: ${result.contentType || "unknown"}`);
      if (result.title) this.print(`标题: ${result.title}`);
      if (result.description) this.print(`摘要: ${result.description}`);
      if (result.language) this.print(`语言: ${result.language}`);
      this.print(
        `长度: ${result.contentLength}${result.truncated ? "（已截断）" : ""}`
      );
      this.print("");
      this.print("正文:");
      this.printBlock(result.content || "(无正文)");
    } catch (error) {
      this.printOperationError("web-fetch 已取消", "web-fetch 失败", error);
    } finally {
      this.finishOperation();
    }
  }

  private async runAgent(task: string): Promise<void> {
    this.beginOperation(`Agent: ${task}`);
    this.lastProcess = [];
    try {
      const result = await this.runtime.runAgent(
        task,
        (trace) => {
          this.recordProcess(trace);
        },
        this.operationAbort?.signal,
        this.conversation
      );
      this.conversation = result.messages;
      this.providerLabel = `${result.provider}/${result.model}`;
      this.sessionPath = result.sessionPath;
      this.printProcessSummary();
      this.print("");
      this.printBlock(result.output);
      this.print("");
      this.print(
        `本轮完成 · ${result.steps} steps · 上下文 ${this.conversation.length} 条消息 · ${result.provider}/${result.model}`
      );
      this.print(`会话: ${result.sessionPath}`);
    } catch (error) {
      this.printOperationError("Agent 已取消", "Agent 失败", error);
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
      this.print("");
      this.print(`[${response.provider}] ${response.query}`);
      if (response.answer) this.print(`回答: ${response.answer}`);
      response.results.forEach((result, index) => {
        this.print(`${index + 1}. ${result.title}`);
        this.print(`   ${result.url}`);
        if (result.snippet) this.print(`   ${result.snippet}`);
      });
      this.print(`搜索完成: ${response.results.length} 条结果`);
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
    this.operationAbort?.abort();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
      process.stdin.pause();
    }
    process.stdin.off("keypress", this.handleKeypress);
    process.stdout.off("resize", this.handleResize);
    process.stdout.write("\n");
    if (force) {
      process.exit(0);
    }
    process.exitCode = 0;
  }
}
