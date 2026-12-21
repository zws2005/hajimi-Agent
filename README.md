# 哈吉米-Agent

一个可交互、可扩展的多网站网页与评论采集 Agent。

输入网址即可采集；也可以直接用自然语言描述想采集的内容（例如“某条微博下的评论”），`哈吉米-Agent` 会先联网搜索找到具体内容页，再自动选择普通网页、商品评论、视频评论或电影评论适配器，提取结构化内容并保存到 `data/pages/`。

## 核心能力

- 普通网页：标题、摘要、作者、发布时间、正文、标题层级、链接和图片。
- 京东商品评论：用户、内容、评分、时间、地区、点赞、回复、图片。
- 抖音视频评论：用户、内容、时间、地区、点赞和回复。
- 社交平台评论：微博、小红书、B站、知乎、快手；用户、内容、时间、点赞、回复和图片。
- 豆瓣电影短评：用户、内容、评分、时间、点赞。
- 电影评论：Letterboxd、IMDb、Rotten Tomatoes 等评论页。
- 单网址采集：一次任务只处理一个网址，输出独立文件。
- 模糊采集：没给网址时，Agent 先按平台和主题搜索，找到具体内容页后再采集；候选不唯一时列出 2-3 个链接让你选择，不会编造 URL。
- 只读 web-fetch：读取单个网址正文并返回终端，不生成 `data/pages/` 采集结果。
- 来源注册表：按域名和 URL 自动选择适配器，新增站点不需要修改 Agent Loop。
- Agent 工具：LLM 可通过 `web_search` 检索互联网，通过 `web_fetch` 阅读网页，通过 `image_read` 识别网页图片中的文字和图表，通过 `crawl_url` 保存采集结果。
- 联网研究：搜索后自动打开最相关的页面核实正文，再给出带来源链接的结论，避免只依据搜索摘要作答。
- 持久化历史：保存 Agent Session 和运行 trace，并在 TUI 中浏览。
- 工具经验记忆：自动把 `web_search`、`web_fetch`、`crawl_url` 的调用指标沉淀到 `data/memory/tools/*.dsh`，不保存原始 query、完整 URL 或网页正文；`after-turn` 会按本轮结果更新置信度和过期时间，并自动压缩、合并重复经验和保留失败经验；设置 `HAJIMI_AGENT_MEMORY_HINTS=1` 后每轮向模型注入最多 3 条高置信度经验（默认关闭）；`before-tool` 会为匹配工具提供只读 `memoryAdvice`，不修改调用参数；TUI `/memory` 可只读查看已沉淀的经验。
- 连续对话：后续任务自动携带当前对话上下文，`/new` 可清空上下文开始新对话。
- 全屏对话界面：内容区占满终端，输入框固定在底部，PageUp/PageDown 或鼠标滚轮浏览历史输出。
- 过程折叠：`/details` 展开或收起工具调用与抓取进度。

## 架构

```text
TUI / CLI
   ↓
AppRuntime
   ├── AgentLoop
   │   ├── LlmProvider
   │   ├── ToolRegistry
   │   ├── Preset / Plugin
   │   └── SessionLog
   ├── WebSearchService
   ├── WebFetchService
   │   └── WebFetchProvider
   │        └── HttpWebFetchProvider (reuses fetchPage)
   └── CrawlSource Registry
        ├── GenericWebPageSource
        ├── JdProductCommentSource
        ├── DouyinVideoCommentSource
        ├── WeiboPostCommentSource
        ├── XiaohongshuNoteCommentSource
        ├── BilibiliVideoCommentSource
        ├── ZhihuAnswerCommentSource
        ├── KuaishouVideoCommentSource
        ├── DoubanMovieCommentSource
        └── MovieReviewPageSource
```

Agent Core 的分层和职责保持不变，站点差异全部封装在来源适配器内部。
Web Fetch 采用与 Web Search 一致的 `types / provider / service / plugin` 结构，
后续可增加 Browser、Proxy 或 Cache Provider。

## 环境要求

- Node.js >= 18.17
- Chromium 或 Google Chrome（京东、抖音、微博、小红书、B站、知乎、快手动态评论）

普通网页和静态评论页不需要浏览器。

## 安装与启动

```bash
cd 哈吉米-Agent
npm install
npm start
```

### 全局命令与同步

把当前项目安装为全局命令 `hajimi-agent` / `hajimi-Agent`：

```bash
npm run sync-global
```

该命令会先构建并执行 `npm install -g .`，再把本地 `.env` 以 `600` 权限同步到全局包目录。
全局命令运行的是全局包中的独立副本；修改本地代码或 `.env` 后需要重新执行 `npm run sync-global`。

交互终端支持：

```text
直接粘贴网址       自动采集
/crawl <网址>      指定网址采集
/crawl <网址> --pages 5
/crawl <网址> --compact  评论 CSV 省略 extra_json
/web-fetch <网址>  只读读取网页正文
/web-fetch <网址> --max-chars 8000  限制返回正文长度
/sites             查看内置内容适配器
/history           查看历史 Agent 会话
/history 1         加载最近一次会话
/memory            只读查看工具经验
/memory web_search 查看指定工具经验，--all 显示全部
/provider          打开 LLM Provider 选择列表
/provider deepseek 直接指定 Provider（auto/bailian/deepseek/demo）
/details           展开或收起输出过程
/details show      重放最近一次过程
/search <关键词>   联网搜索
/trace             查看最新 trace
/session           显示当前或最近一次会话路径
/new               开始新对话，清空上下文
/clear             清空内容区，历史日志不删除
/help              显示帮助
/quit              退出
```

任务运行中按 `Ctrl+C` 可取消；底部状态行显示当前步骤和已耗时，
状态栏显示当前 provider/model。

TUI 中的自然语言任务会保留对话上下文，可以直接追问上一个任务；
输入 `/new` 清空上下文开始新对话。取消或失败的任务不会写入上下文。
历史对话超过上下文预算时会自动省略较早轮次，单条工具结果也会限制长度，
避免多轮任务无限推高模型上下文与费用。
TUI 默认按 `.env` 中的 Key 自动选择 Provider，同时存在多个 Key 时优先 DeepSeek。点击顶部的 `[ 模型: … ]` 按钮，
或输入 `/provider` 会打开界面内的 Provider 选择列表，点击某一行即可切换；
`/provider deepseek` 可直接指定，`/provider auto` 恢复自动选择。

界面进入终端备用屏幕并占满整个窗口：顶部左侧是吉祥物和带边框的介绍文段，其下显示标题和模型，中间为可滚动内容区，
底部固定状态行和三行输入框。输出按终端宽度自动换行，退出时恢复原终端内容。
TUI 的吉祥物与助手角色名为哈吉米：任务标题显示为 `[任务] 哈吉米: …`，最终回复用带 `● 哈吉米 回复` 标题的边框盒展示。

内容区使用内部滚动缓冲，按 `PageUp`/`PageDown` 或转动鼠标滚轮查看历史；
终端启用鼠标上报，点击顶部 `[ 模型: … ]` 按钮或选择列表中的行可直接切换 Provider，
点击输入框右侧的 `➤` 可直接发送当前输入，等同按 `Enter`；
按住鼠标左键拖动即可选中文本，拖动中可用滚轮滚动并继续扩大选区，再点击右键或按 `Ctrl+C` 复制。

输入区使用固定在底部的框式对话框：

```text
╭─ 输入 ───────────────────────────────────╮
│ › 粘贴网址或输入命令                     │
╰─ /help 帮助 ─────────────────────────────╯
```

输入 `/help` 或点击底部 `/help 帮助` 按钮会打开帮助页，点击 `[返回]` 或按 `Esc` 回到对话。

支持左右移动、Backspace/Delete、Home/End、上下键命令历史、`Ctrl+U` 清空当前行、
`Ctrl+L` 清空内容区、点击顶部 `[ 模型: … ]` 按钮打开 Provider 选择列表、
`PageUp`/`PageDown` 滚动内容区和 `Esc` 清空当前输入；
有选区时 `Ctrl+C` 复制；无选区时运行中取消任务，空闲时退出；`Ctrl+D` 退出。

## 命令行采集

```bash
# 普通网页
npm run crawl -- https://example.com/article

# 京东商品评论
npm run crawl -- https://item.jd.com/100012043978.html --pages 5

# 提前保存登录状态（不提前运行也可以，采集时会自动弹出登录窗口）
npm run login -- jd
npm run login -- douyin
npm run login -- weibo
npm run login -- xiaohongshu
npm run login -- bilibili
npm run login -- zhihu
npm run login -- kuaishou

# 抖音视频评论
npm run crawl -- https://www.douyin.com/video/<视频ID> --pages 3

# 社交平台评论
npm run crawl -- https://weibo.com/<用户ID>/<微博ID>
npm run crawl -- https://www.xiaohongshu.com/explore/<笔记ID>
npm run crawl -- https://www.bilibili.com/video/BV<视频ID>
npm run crawl -- https://www.zhihu.com/question/<问题ID>/answer/<回答ID>
npm run crawl -- https://www.kuaishou.com/short-video/<视频ID>

# 豆瓣电影短评（公开页面，无需登录）
npm run crawl -- https://movie.douban.com/subject/<电影ID>/ --pages 3

# 评论 CSV 省略 extra_json，只保留常用列
npm run crawl -- https://www.douyin.com/video/<视频ID> --compact

# 电影评论页
npm run crawl -- https://letterboxd.com/film/example/reviews/

# 只读读取网页，不生成文件
npm run web-fetch -- https://example.com/article
npm run web-fetch -- https://example.com/article --max-chars 8000 --json
```

常用参数：

```text
--output <path>    指定输出文件
--pages <n>        评论加载页数或批次数
--page-size <n>    每页条目数
--delay-ms <n>     页面或滚动批次等待时间
--compact          评论 CSV 省略 extra_json 大字段
```

不指定输出路径时，结果保存在：

```text
data/pages/<域名和路径>-<时间戳>.json
data/pages/<域名和路径>-<时间戳>.csv
```

## web-fetch

`web-fetch` 是独立的只读能力，不会生成 `data/pages/` 采集结果：

```bash
npm run web-fetch -- <网址>
```

返回：

- HTTP 状态和最终 URL
- Content-Type
- 标题、摘要、作者、发布时间和语言
- 可读正文
- 正文长度与是否截断

使用 `--json` 输出完整结构，使用 `--max-chars` 控制正文长度。
Agent 中对应的工具名是 `web_fetch`；需要保存采集结果时仍使用 `crawl_url`。

模块结构、Provider 接口和扩展方式见
[src/core/web-fetch/README.md](src/core/web-fetch/README.md)。

## Web Search / Web Fetch 后端

Web Search：

| Provider | 环境变量 | 说明 |
| --- | --- | --- |
| `bing` | `WEB_SEARCH_PROVIDER=bing` | 默认，无需 Key |
| `duckduckgo` | `WEB_SEARCH_PROVIDER=duckduckgo` | 无需 Key |
| `tavily` | `WEB_SEARCH_PROVIDER=tavily` + `TAVILY_API_KEY` | Tavily Search API |
| `deepseek` | `WEB_SEARCH_PROVIDER=deepseek` + `DEEPSEEK_SEARCH_API_KEY`（或 `DEEPSEEK_TOOLS_API_KEY` / `DEEPSEEK_API_KEY`） | DeepSeek Tools Search API |
| `firecrawl` | `WEB_SEARCH_PROVIDER=firecrawl` + `FIRECRAWL_API_KEY` | Firecrawl Search API，中文搜索效果好 |
| `serper` | `WEB_SEARCH_PROVIDER=serper` + `SERPER_API_KEY` | Serper Google Search API |
| `so` | `WEB_SEARCH_PROVIDER=so` | 360 搜索 HTML 兜底（也接受别名 `360`），无需 Key，建议放降级链末尾 |

Web Fetch：

| Provider | 环境变量 | 说明 |
| --- | --- | --- |
| `http` | `WEB_FETCH_PROVIDER=http` | 默认，复用项目 fetchPage |
| `tavily` | `WEB_FETCH_PROVIDER=tavily` + `TAVILY_API_KEY` | Tavily Extract API |
| `deepseek` | `WEB_FETCH_PROVIDER=deepseek` + `DEEPSEEK_FETCH_API_KEY`（或 `DEEPSEEK_TOOLS_API_KEY` / `DEEPSEEK_API_KEY`） | DeepSeek Tools Fetch API |
| `firecrawl` | `WEB_FETCH_PROVIDER=firecrawl` + `FIRECRAWL_API_KEY` | Firecrawl Scrape API，返回 Markdown |
| `serper` | `WEB_FETCH_PROVIDER=serper` + `SERPER_API_KEY` | Serper Scrape API，返回正文、Markdown 和页面元数据 |
| `browser` | `WEB_FETCH_PROVIDER=browser` | 本地 Chromium 无头渲染动态页/反爬页，复用站点登录 Cookie/Storage State，无需 Key |

为避免配置 LLM Key 后自动产生第三方搜索费用，`tavily`、`deepseek`、
`firecrawl` 和 `serper` 搜索/抓取后端需要显式设置 `WEB_SEARCH_PROVIDER` 或
`WEB_FETCH_PROVIDER`。两个变量都支持逗号分隔的降级链，例如
`WEB_SEARCH_PROVIDER=firecrawl,tavily`：优先使用 Firecrawl，报错或返回空结果
时自动切换到 Tavily。各后端的具体计费和限速以其官方 API 文档为准。
Firecrawl 未配置 Key 时也能以较低限速匿名调用，但建议配置 `FIRECRAWL_API_KEY`。
`so`（360 搜索）无需 Key，适合作为最后兜底，例如
`WEB_SEARCH_PROVIDER=tavily,firecrawl,serper,so`；其单次请求默认有 10 秒超时。

普通网页通过 `crawl_url` 保存时，如果原生抓取遇到 PDF/二进制响应、反爬验证页
或空正文，会自动改用已配置的 `WEB_FETCH_PROVIDER` 重试，并把结果继续写成
JSON；未配置或使用 `http` 时不会产生额外费用。

```bash
# Tavily Search + Extract
export TAVILY_API_KEY="tvly-..."
export WEB_SEARCH_PROVIDER=tavily
export WEB_FETCH_PROVIDER=tavily

# DeepSeek Search + Fetch（可与模型使用不同的 Key/端点）
export DEEPSEEK_SEARCH_API_KEY="..."
export DEEPSEEK_FETCH_API_KEY="..." # 或共用一个 DEEPSEEK_TOOLS_API_KEY
export DEEPSEEK_SEARCH_ENDPOINT="https://api.deepseek.com/v1/tools/search"
export DEEPSEEK_FETCH_ENDPOINT="https://api.deepseek.com/v1/tools/fetch"
export WEB_SEARCH_PROVIDER=deepseek
export WEB_FETCH_PROVIDER=deepseek

# Firecrawl Search + Scrape
export FIRECRAWL_API_KEY="fc-..."
export WEB_SEARCH_PROVIDER=firecrawl
export WEB_FETCH_PROVIDER=firecrawl

# Serper Google Search + Scrape
export SERPER_API_KEY="..."
export WEB_SEARCH_PROVIDER=serper
export WEB_FETCH_PROVIDER=serper
```

Firecrawl 免费额度约为每月 1,000 credits（一次 search 约 2 credits，
一次 scrape 约 1 credit），抓取的是 Firecrawl 云端结果。它不能读取需要
登录态的页面；京东、抖音、微博等登录风控站点仍请使用本地浏览器采集器或
配置 Cookie。

## 通用网页输出

JSON 记录包含：

- `url` / `finalUrl`
- `title` / `description` / `siteName`
- `author` / `publishedAt` / `language`
- `content`
- `headings`
- `links`
- `images`
- `extractor` / `fetchedAt`

通用网页适配器只处理服务端返回的 HTML，不执行 JavaScript。

## 评论输出

评论统一输出为 CSV：

- `source`
- `item_id` / `item_url` / `item_title`
- `comment_id` / `author` / `content`
- `rating` / `created_at` / `location`
- `likes` / `reply_count` / `images`
- `extra_json` / `fetched_at`

加 `--compact` 时省略 `extra_json`，其余列不变，便于直接查看评论。

动态评论使用系统 Chromium 读取正常页面中已经加载的评论响应，不实现或破解站点签名算法。

## 登录状态

京东、抖音、微博、小红书、B站、知乎和快手可能根据地区、频率和登录状态触发风控。
采集这些站点时，如果未检测到有效登录状态，程序会**自动打开可见浏览器登录窗口**；
完成登录后自动保存登录状态并继续采集，不需要先手动运行命令。若登录后仍取不到评论，
采集器会提示并再打开一次登录窗口重新登录、重试一次。

登录状态保存在 `data/auth/<site>-storage-state.json`（已加入 `.gitignore`，
权限 `600`），后续采集会自动使用。自动登录需要交互式终端和图形界面；
服务器或无界面环境可用 `HAJIMI_INTERACTIVE_LOGIN=0` 关闭，并提前运行：

```bash
npm run login -- jd
npm run login -- douyin
npm run login -- weibo
npm run login -- xiaohongshu
npm run login -- bilibili
npm run login -- zhihu
npm run login -- kuaishou
```

也可以手动配置：

```bash
export JD_COOKIE="pt_key=...; pt_pin=...;"
export DOUYIN_COOKIE="sessionid=...; ..."
export WEIBO_COOKIE="SUB=...; ..."
export XIAOHONGSHU_COOKIE="web_session=...; ..."
export BILIBILI_COOKIE="SESSDATA=...; DedeUserID=...; ..."
export ZHIHU_COOKIE="z_c0=...; ..."
export KUAISHOU_COOKIE="userId=...; kuaishou.server.web_st=...; ..."

export JD_STORAGE_STATE="/absolute/path/jd-storage-state.json"
export DOUYIN_STORAGE_STATE="/absolute/path/douyin-storage-state.json"
export WEIBO_STORAGE_STATE="/absolute/path/weibo-storage-state.json"
export XIAOHONGSHU_STORAGE_STATE="/absolute/path/xiaohongshu-storage-state.json"
export BILIBILI_STORAGE_STATE="/absolute/path/bilibili-storage-state.json"
export ZHIHU_STORAGE_STATE="/absolute/path/zhihu-storage-state.json"
export KUAISHOU_STORAGE_STATE="/absolute/path/kuaishou-storage-state.json"

export CHROMIUM_PATH="/usr/bin/chromium"
```

登录 Cookie 只从本地环境变量读取，不写入输出文件。

豆瓣电影短评是公开静态页面，不需要登录；`DOUBAN_COOKIE` 可选，仅用于提高频率限制下的稳定性。

## Agent 模型

无 API Key 时使用 Demo Provider 验证 Agent Loop。配置百炼或 DeepSeek 后可使用自然语言任务：

```bash
export DASHSCOPE_API_KEY="..."
npm run agent -- "抓取 https://example.com/article 并总结正文"

export DEEPSEEK_API_KEY="..."
npm run agent -- --provider deepseek "抓取 https://example.com/article"

# 使用联网研究预设（搜索 + 读取正文核实）
npm run agent -- --preset research "查一下 Node.js 当前 LTS 版本"
```

TUI 的 Agent 默认使用「联网研究」预设；`npm run agent` 默认 `crawler`，
需要联网研究时显式传入 `--preset research`。研究预设会先调用 `web_search`，
再至少调用一次 `web_fetch` 读取最相关链接的正文，核实后才作答。

环境变量模板见 `.env.example`。

## 历史与过程

Agent 会话保存在：

```text
data/agent-sessions/*.jsonl
```

运行 trace 保存在：

```text
data/app-traces/*.jsonl
```

TUI 重启后会读取历史会话摘要。`/details off` 会隐藏后续工具调用和抓取进度；`/details show` 可重放最近一次过程。

工具经验保存在：

```text
data/memory/tools/*.dsh
```

默认开启；`HAJIMI_AGENT_MEMORY=0` 关闭，`HAJIMI_AGENT_STATE_DIR` 可迁移状态目录。
设置 `HAJIMI_AGENT_MEMORY_HINTS=1` 后，Agent 每轮第一步会把最多 3 条高置信度、
未过期经验（总长不超过 1,000 字符）作为“仅供参考”提示追加到系统提示；该开关默认关闭。
工具调用前，`before-tool` 会为匹配工具、且累计至少 3 次观察的经验生成只读
`memoryAdvice` 并附加到 `ToolContext`；AgentLoop 不会改写工具参数，Provider 建议需等 Router 落地。
每轮结束后，`after-turn` 会按本轮结果更新置信度、观察数、成功率和过期时间；
同一轮内重复的成功调用只让最后一次影响置信度。经验会自动压缩：删除过期低置信度条目、
合并重复条目、保留高置信度失败经验；压缩或 schema 迁移前会生成 `.dsh.bak`。
旧版 `.dsh` 会在加载时补齐缺失字段并迁移，无法识别的版本按损坏文件隔离。
设置 `HAJIMI_AGENT_MEMORY_READONLY=1` 可把状态目录当作只读经验包：仍可检索、
注入 Hint 和生成建议，但不会创建 `.salt`、写入 `.dsh` 或生成备份。
经验文件已在 `.gitignore` 中忽略；插件不会上传或共享经验。
在 TUI 中输入 `/memory` 可只读查看工具统计，`/memory <工具名>` 查看具体条目
（默认 20 条，`--all` 显示全部）；该操作不会创建 `.salt`、写入 `.dsh` 或生成备份。

## 测试

```bash
npm test
```

测试覆盖：

- 通用网页提取与 URL 注册
- 京东评论 JSONP 和 DOM 解析
- 抖音评论解析
- 微博、小红书、B站、知乎、快手评论解析与 URL 路由
- 豆瓣电影短评 HTML 解析
- 评论 CSV 紧凑输出（`--compact` 省略 `extra_json`）
- 电影评论 JSON-LD 解析
- Agent Loop、ToolRegistry、Provider 和 Session
- 工具经验写入、脱敏、损坏文件与写失败隔离
- `after-turn` 归因、失败经验 TTL、压缩合并与 `.dsh.bak`
- schema 迁移、只读经验包与 `HAJIMI_AGENT_STATE_DIR`
- TUI `/memory` 只读快照、过期标记与条目上限
- `before-tool` 只读建议与工具参数不变性
- TUI 历史会话读取与格式化

## 安全与限制

- 不绕过登录、验证码、付费墙或访问控制。
- 不生成或破解站点签名。
- 不包含分布式爬虫、代理池和定时任务。
- 动态页面可用性受站点结构、登录状态、地区和访问频率影响。
- 采集前应遵守目标网站的服务条款、robots.txt 和当地法律。

## 扩展站点

新增站点时实现一个 `CrawlSource<T>`：

- 静态分页页面：提供 `buildPageUrl`、`parsePage` 和 `serialize`。
- API 或动态页面：提供 `collect`。
- 在 `src/sources/registry.ts` 中按 URL 选择它。

AgentLoop、ToolRegistry、Session、Preset、TUI 和输出写入流程无需修改。
