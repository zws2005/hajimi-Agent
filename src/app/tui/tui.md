# 哈吉米-Agent TUI 模块说明

## 1. 模块定位

`src/app/tui` 实现聊天式终端 Agent 控制台。它负责：

1. 显示项目摘要和对话记录。
2. 接收网址、自然语言任务和斜杠命令。
3. 调用 `AppRuntime` 执行 Agent、Web Search 或单网址采集。
4. 显示模型、工具 trace、最终回复和 Session 路径。

TUI 不直接实现爬虫、模型调用或搜索逻辑。

## 2. 文件结构

```text
src/app/
├── config.ts     # 环境变量与路径
├── env.ts        # .env 加载
├── index.ts      # 应用启动入口
├── presets.ts    # crawler / research Preset
├── prompt.ts     # Agent system prompt
├── runtime.ts    # Agent、Web Search、采集和 Trace
├── trace.ts      # JSONL 运行追踪
└── tui/
    ├── index.ts         # 导出 Tui
    ├── logo.ts          # 顶部吉祥物哈吉米图标（真彩色半块像素）
    ├── memory-format.ts # `/memory` 只读经验列表格式化
    ├── tui.ts           # 聊天界面与键盘状态机
    ├── README.md        # 使用说明
    └── tui.md           # 当前模块说明
```

## 3. 依赖关系

```mermaid
graph TD
  INDEX["app/index.ts"] --> ENV["app/env.ts"]
  INDEX --> RUNTIME["app/runtime.ts"]
  INDEX --> TUI["tui/tui.ts"]
  TUI --> RUNTIME
  RUNTIME --> PRESET["app/presets.ts"]
  RUNTIME --> LLM["core/llm"]
  RUNTIME --> AGENT["core/agent-loop"]
  RUNTIME --> WEB["core/websearch"]
  RUNTIME --> FETCH["core/web-fetch"]
  RUNTIME --> TRACE["app/trace.ts"]
  TUI --> READLINE["node:readline"]
```

## 4. 启动流程

```text
npm start
  → clean dist + tsc
  → node dist/src/app/index.js
  → loadEnvFile()
  → new AppRuntime()
  → new Tui(runtime).start()
  → 渲染聊天界面
```

## 5. 界面

| 区域 | 内容 |
| --- | --- |
| 顶部图标 | 居中的吉祥物哈吉米像素图标（透明背景、只保留角色），使用真彩色半块字符绘制 |
| 顶部标题 | 产品名称、模型和分隔线 |
| 会话区 | 占满剩余高度的内容区，按终端宽度自动换行，可滚动 |
| 状态行 | 就绪状态、滚动位置或运行中的任务耗时 |
| 输入区 | 固定在底部的三行闭合框，包含输入、右侧 `➤` 发送按钮和操作帮助 |
| 过程区 | 可通过 `/details` 展开或收起的工具调用和抓取进度 |

TUI 进入终端备用屏幕，用内部缓冲保存输出并绘制固定布局；
内容超过会话区高度时，可用 `PageUp`/`PageDown` 或鼠标滚轮滚动。
顶部居中显示吉祥物哈吉米的 32×32 像素图标，由 `logo.ts` 中的像素数据以真彩色半块字符绘制，
背景透明且只保留角色；终端高度不足 24 行或宽度不足 36 列时自动隐藏，布局回退为无图标版本。
哈吉米同时是 TUI 的助手角色名：任务标题显示为 `[任务] 哈吉米: …`，最终回复标题显示为 `● 哈吉米 回复`。
每个任务的标题行（`▼ [任务] … [收起]`）以及 `/search`、`/web-fetch` 的结果都是可折叠输出块：
输入 `/fold [on|off|编号]` 收起或展开；鼠标点击 `[收起]`/`[展开]` 也可以切换。没有工具调用的任务不显示折叠按钮。底部 `/help 帮助` 按钮打开帮助页，帮助页的 `[返回]` 按钮或 `Esc` 回到对话；其余内容点击不响应（顶部 `[ 模型: … ]` 按钮和展开后的选择列表除外）。
关键信息用加粗和颜色标注：任务标题青色，错误红色，警告黄色，完成提示绿色，
采集输出路径和哈吉米回复标题高亮。终端字号由终端本身控制，TUI 不做修改。
顶部标题栏的 `[ 模型: … ]` 是可点击按钮：点击打开 Provider 选择列表，
点击列表中的某一行立即切换，再次点击标题栏或按 `Esc` 关闭。
退出时关闭鼠标上报并恢复原来的终端内容。

## 6. 输入与命令

普通网址：直接调用单网址采集服务，并根据 ID/域名选择网页、商品评论、视频评论或电影评论适配器。普通文本：使用 `research` Preset 启动 Agent。

| 命令 | 动作 |
| --- | --- |
| `/help` | 打开帮助页；点击 `[返回]` 或按 `Esc` 回到对话 |
| `/crawl [网址]` | 抓取一个网址；省略网址时等待下一次输入 |
| `/crawl 网址 --pages N` | 指定评论加载批次数 |
| `/crawl 网址 --compact` | 评论 CSV 省略 `extra_json` 大字段 |
| `/web-fetch 网址` | 只读获取网页正文，不生成采集结果 |
| `/sites` | 显示普通网页和评论来源适配器 |
| `/history` | 列出最近 Agent 会话 |
| `/history <编号\|latest>` | 加载历史会话 |
| `/memory [工具名] [--all]` | 只读查看工具经验统计或指定工具的条目 |
| `/provider [auto\|bailian\|deepseek\|demo]` | 打开 Provider 选择列表，或直接指定 |
| `/details [on\|off\|show]` | 切换过程显示或重放最近一次过程 |
| `/fold [on\|off\|编号]` | 收起或展开任务以及 `/search`、`/web-fetch` 的输出块 |
| `/search <关键词>` | 直接执行 Web Search |
| `/trace` | 显示最新 trace 文件最近 20 行 |
| `/session` | 显示最近一次 Agent Session 路径 |
| `/clear` | 清空内容区，不删除日志 |
| `/quit` | 退出 |

`Esc` 清空输入，左右键/Home/End 移动光标，上下键浏览命令历史，
`PageUp`/`PageDown` 或鼠标滚轮滚动内容区，`Ctrl+L` 清空内容区。
鼠标点击响应顶部 `[ 模型: … ]` 按钮、Provider 列表行、折叠标签、底部 `/help 帮助`
按钮、输入框右侧的 `➤` 发送按钮和帮助页的 `[返回]` 按钮；按住鼠标左键拖动可选中文本，拖动中转动滚轮会滚动内容并继续扩大选区，再点击右键或按 `Ctrl+C`
通过终端剪贴板协议（OSC 52）复制。点击 `➤` 与按 `Enter` 相同，会立即发送当前输入。
`Ctrl+C` 或 `/quit` 退出；有选区时 `Ctrl+C` 先复制，运行中有选区时复制后再次 `Ctrl+C` 可取消任务。
输出过程默认展开，输入 `/details` 可收起。

## 7. Agent 执行流程

```text
用户输入
  → 网址：Tui.runUrlCrawl()
  → AppRuntime.crawlUrl()
  → 来源注册表选择适配器
  → 抓取一个网址并写入 data/pages/

用户输入
  → /web-fetch：Tui.runWebFetch()
  → AppRuntime.webFetch()
  → 返回网页正文，不生成采集结果

用户输入
  → 自然语言：Tui.runAgent()
  → AppRuntime.runAgent()
  → selectProvider() 读取 /provider 选择、.env 或环境变量
  → getAppPresetRegistry().get("research")
  → AgentLoop(provider, tools, preset.plugins, preset.systemPrompt)
  → tool/call / tool/result 事件
  → 工具 trace 写入普通终端，或按 /details 状态收起
  → 最终回复
  → 本轮完成
```

模型会从 `provider: auto` 更新为实际的 `bailian/qwen-plus`、`deepseek/deepseek-chat` 或 `demo/demo`。

## 8. Web Search 与 Trace

Web Search 支持：

- Bing（默认，无需 Key）
- DuckDuckGo
- Tavily（`TAVILY_API_KEY`）

Web Search trace 记录：

```text
websearch/start
websearch/provider
websearch/request
websearch/response
websearch/result
websearch/error
```

`/search` 会在会话区显示工具 trace 和结果；`/trace` 显示最新 JSONL trace 文件最近 20 行。

## 9. 状态模型

```ts
sessions: SessionSummary[]
busy: boolean
closed: boolean
detailsExpanded: boolean
lastProcess: string[]
providerLabel: string
providerOverride: string  // /provider 手动指定的名称，空为自动
providerMenuIndex: number // Provider 选择列表的选中项，-1 为关闭
providerMenuFirstRow: number // 选择列表第一行在屏幕上的行号，用于鼠标点击命中
sessionPath: string
logicalLines: string[]   // 未换行的输出
contentLines: string[]   // 按当前宽度换行后的输出
foldBlocks: FoldBlock[]  // 任务与 web-search / web-fetch 可折叠输出块
streamingFold: FoldBlock | null // 运行中的任务块，随输出增长
scrollOffset: number     // 距离底部的行数
```

## 10. 退出与清理

退出时：

- 关闭输入事件和鼠标滚轮上报
- 离开备用屏幕，恢复原来的终端内容和光标
- 恢复普通终端输入

## 11. 设计边界

当前 TUI 不包含：

- 流式模型 token 输出
- 多窗口
- 命令历史持久化（Agent Session 历史已支持）
- Agent 任务取消（仅 Ctrl+C 退出）
- 多 Session 切换

这些能力可以在现有 `AppRuntime` 和 Session 基础上继续扩展。
