# src/app/tui

这是 `zws-Agent` 的交互式终端 UI。

```bash
npm start
```

界面进入终端备用屏幕并占满整个窗口，退出后恢复原来的终端内容。内容区按终端宽度自动换行，顶部显示标题和模型，底部固定状态行与输入框。

```text
─ zws-Agent ───────────────────────────────── auto ─
───────────────────────────────────────────────────
# 任务输出、工具过程、Agent 回复（自动换行）
# 内容区占满剩余高度，可滚动查看历史
 就绪 · PageUp/PageDown 或滚轮查看历史
╭─ 输入 ───────────────────────────────────────────╮
│ › 输入网址、任务或命令                           │
╰─ Enter 发送 · /help 帮助 · 过程:展开 · auto ─────╯
```

## 输入方式

- 直接粘贴网址：执行单网址抓取，不需要模型 API Key。
- 支持普通网页、京东商品评论、抖音视频评论和电影评论；对应 URL 会自动选择适配器。
- 直接输入自然语言任务：使用 `research` Preset 启动 Agent，模型从 `.env` 自动选择。
- `/crawl [网址]`：抓取一个网址；不传网址时下一条输入会被作为网址。
- `/crawl <网址> --pages 5`：指定评论加载批次数。
- `/web-fetch <网址>`：只读获取网页正文，不生成采集结果。
- `/web-fetch <网址> --max-chars 8000`：控制正文长度。
- `/sites`：查看评论和通用网页适配器。
- `/history`：列出最近 20 个 Agent 会话。
- `/history <编号>`：加载指定会话；`/history latest` 加载最近一次。
- `/provider`：打开 Provider 选择列表，用上下键或鼠标点击选择并确认。
- `/provider deepseek`：直接指定 Provider（`auto`/`bailian`/`deepseek`/`demo`）。
- `Ctrl+G`：随时打开 Provider 选择列表（VS Code 终端请用这个）。
- `/details`：切换输出过程展开/收起。
- `/details show`：重放最近一次工具调用和抓取过程。
- `/help`：显示命令。
- `/search <关键词>`：直接调用 `web_search`。
- `/trace`：查看最新 trace 文件最近 20 行。
- `/session`：显示最近一次 Agent 会话路径。
- `/clear`：清空内容区，不删除日志。
- `/quit` 或 `Ctrl+C`：退出。
- `Esc`：清空当前输入框。
- 左右键 / Home / End：移动输入光标。
- 上下键：浏览本次终端运行中的命令历史。
- `PageUp` / `PageDown` 或鼠标滚轮：滚动内容区查看历史输出。
- 点击顶部 `[ 模型: … ]` 按钮：打开或关闭 Provider 选择列表；
  点击列表中的某一行直接切换，再次点击顶部按钮或按 `Esc` 取消。
- `Ctrl+G`：打开 Provider 选择列表（上下键选择，回车确认，Esc 取消）；
  `Ctrl+P` 在未被 VS Code 等宿主截获的终端中同样有效。
- `Shift` + 拖动：在启用滚轮上报后选中并复制文本。

重启 TUI 后仍会从 `data/agent-sessions/` 读取会话摘要，不再丢失历史查看入口。

输出过程展开时，工具调用会实时显示：

```text
● web_search {"query":"人工智能最新进展","maxResults":3}
✔ web_search 643 ms
```

输入 `/details off` 后，后续只显示任务结果，不显示工具调用和抓取进度；
输入 `/details show` 可以重新查看最近一次过程。

完整模块设计见 [tui.md](tui.md)。
