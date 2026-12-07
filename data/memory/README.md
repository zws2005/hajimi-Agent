# 工具记忆状态

本目录存放 `.dsh` 工具经验记忆文件。

- 一个 `.dsh` 文件对应一个工具。
- 运行时经验由 `ToolExperienceMemoryPlugin` 写入。
- Provider 选择、API Key 和凭据仍保存在 `.env`。
- `.dsh` 文件不得包含密钥、Cookie 或完整网页内容。

当前工具文件在首次使用时自动创建：

- `tools/web_search.dsh`
- `tools/web_fetch.dsh`
- `tools/crawl_url.dsh`

记忆插件默认启用，并在工具执行后更新这些文件。设置
`HAJIMI_AGENT_MEMORY=0` 可关闭。运行时生成的 `.dsh` 文件已被 git
忽略，不应提交。