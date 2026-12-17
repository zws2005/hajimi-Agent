# core/agent-loop

这是最小化的 Agent 驱动器。

- `index.ts`：执行“模型调用 → 工具调用 → 工具结果 → 下一轮模型调用”的循环，记录会话事件，限制最大步数，传递取消信号，并持久化会话日志。达到 `maxSteps` 时会禁用工具再调用一次模型，让它基于已收集的结果输出最终总结。传入历史时按完整轮次裁剪到 `historyCharBudget`（默认约 32,000 字符），避免上下文无限增长；最新一轮始终保留，工具调用与结果保持配对。单轮工具结果超过 `maxContextChars` 时，从最早的调用开始压缩（保留首尾，单条至少保留 2,000 字符），避免多轮检索把请求体撑大；已有工具结果后若模型请求失败，会尝试禁用工具生成总结，总结也失败时直接拼接已有工具结果摘要作为兜底输出。每轮会把所有模型调用（含达到上限后的总结调用）返回的 token 用量累加为 `usage`，写入 `turn/end` 记录并随 `AgentRunResult` 返回。`before-step` Hook 返回的 `systemAppend` 会追加到系统提示，同一段文本每轮只追加一次；`before-tool` Hook 返回的 `memoryAdvice` 会附加到该次工具调用的 `ToolContext.memoryAdvice`，工具调用参数保持原样。
- `crawler-tools.ts`：把多网站单网址抓取封装成 Agent 工具。

该循环遵循 DeepSeek Harness core 的基本模式：模型返回工具调用后，程序执行工具并把结果回填给模型，直到模型给出最终回答。
