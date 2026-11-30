# zws-Agent 产品需求

## 1. 产品定位

`zws-Agent` 是一个可交互、可扩展的多网站采集 Agent。用户输入一个 HTTP/HTTPS 网址，系统自动识别内容类型并提取网页正文或评论数据。

产品不绑定任何单一内容站点。Agent Core、ToolRegistry、Session、Preset、TUI 和抓取循环保持独立，站点差异由 `CrawlSource<T>` 适配器处理。

## 2. 核心目标

- 支持一次输入一个网址并完成采集。
- 按 URL 自动选择通用网页或专用评论适配器。
- 将结构化结果保存为 JSON 或 CSV。
- 支持普通终端自由滚动和过程展开/收起。
- 支持历史 Agent 会话浏览。
- 支持 LLM 通过 `crawl_url` 工具执行采集。
- 支持联网搜索，并在搜索后读取正文核实来源再作答。
- 新增站点时不修改 Agent Loop。

## 3. 功能需求

### 3.1 采集

| 编号 | 需求 | 状态 |
| --- | --- | --- |
| FR-01 | 输入单个 HTTP/HTTPS 网址并采集 | 已实现 |
| FR-02 | 普通网页元数据、正文、标题、链接和图片提取 | 已实现 |
| FR-03 | 京东商品评论采集 | 已实现 |
| FR-04 | 抖音视频评论采集 | 已实现 |
| FR-05 | Letterboxd、IMDb、Rotten Tomatoes 等电影评论页采集 | 已实现 |
| FR-06 | 来源注册表与适配器扩展机制 | 已实现 |
| FR-07 | 评论 JSONP、JSON、HTML 和 JSON-LD 解析 | 已实现 |
| FR-08 | 超时、重试、请求头和原子文件写入 | 已实现 |
| FR-08A | 只读 web-fetch 返回网页正文且不生成采集输出 | 已实现 |

### 3.2 交互

| 编号 | 需求 | 状态 |
| --- | --- | --- |
| FR-09 | TUI 直接粘贴网址采集 | 已实现 |
| FR-10 | `/crawl URL --pages N` 采集参数 | 已实现 |
| FR-11 | `/history` 列出和加载历史会话 | 已实现 |
| FR-12 | `/details` 展开、收起和重放输出过程 | 已实现 |
| FR-13 | 全屏对话界面，内容区占满终端并支持 PageUp/PageDown 与鼠标滚轮滚动 | 已实现 |
| FR-14 | `/trace` 查看运行 trace | 已实现 |
| FR-15 | `/search` 执行 Web Search | 已实现 |
| FR-15A | 连续对话上下文，`/new` 清空并开始新对话 | 已实现 |
| FR-15B | TUI 通过点击顶部模型按钮、`Ctrl+G` 或 `/provider` 打开列表并手动切换 LLM Provider | 已实现 |

### 3.3 Agent Core

| 编号 | 需求 | 状态 |
| --- | --- | --- |
| FR-16 | append-only Session 事件日志 | 已实现 |
| FR-17 | ToolRegistry、Schema 和统一错误处理 | 已实现 |
| FR-18 | 模型调用与工具调用循环 | 已实现 |
| FR-19 | 可替换 LLM Provider | 已实现 |
| FR-20 | Preset 与 Plugin 扩展 | 已实现 |
| FR-21 | `crawl_url` Agent 工具 | 已实现 |
| FR-21A | `web_fetch` Agent 只读工具 | 已实现 |
| FR-21B | Web Fetch 支持可替换 Provider 和独立 Plugin | 已实现 |
| FR-21C | Web Search 支持 Tavily 和 DeepSeek Tools Search | 已实现 |
| FR-21D | Web Fetch 支持 Tavily Extract 和 DeepSeek Tools Fetch | 已实现 |
| FR-21E | 研究型 Agent 搜索后读取正文核实来源再作答 | 已实现 |
| FR-22 | Demo、百炼和 DeepSeek Provider | 已实现 |

### 3.4 输出

| 编号 | 需求 | 状态 |
| --- | --- | --- |
| FR-23 | 普通网页输出 JSON | 已实现 |
| FR-24 | 评论输出统一字段 CSV | 已实现 |
| FR-25 | 独立时间戳文件名 | 已实现 |
| FR-26 | 原始评论对象与采集时间可追溯 | 已实现 |

## 4. 非功能需求

- TypeScript 严格模式。
- 关键模块提供自动化测试。
- 浏览器动态采集使用 Playwright Core 和系统 Chromium。
- 不实现或破解站点签名，不绕过验证码和访问控制。
- 登录 Cookie 和 storage state 不写入输出。
- 普通网页采集不依赖 Python。

## 5. 非目标

- 商业级分布式爬虫。
- 代理池、验证码处理和反封禁服务。
- 自动登录账号。
- 多租户 Web 服务。
- 生产级计费、审批和审计平台。

## 6. 验收标准

```bash
npm install
npm test
npm start
```

验收要求：

- 普通网页 URL 生成 JSON。
- 受支持评论 URL 生成 CSV。
- Agent Session 和 trace 正常写入。
- TUI 可自由滚动、加载历史和切换过程显示。
- 不包含单一内容站点的专用业务依赖。
