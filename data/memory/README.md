# Tool Memory State

This directory contains `.dsh` Tool Experience Memory files.

- One `.dsh` file represents one tool.
- Runtime experience is written by `ToolExperienceMemoryPlugin`.
- Provider selection, API keys and credentials remain in `.env`.
- `.dsh` files must not contain secrets, cookies or complete web content.

Current tool files are created automatically on first use:

- `tools/web_search.dsh`
- `tools/web_fetch.dsh`
- `tools/crawl_url.dsh`

The memory plugin is enabled by default and updates these files after tool
execution. Set `HAJIMI_AGENT_MEMORY=0` to disable it. Runtime `.dsh` files are
ignored by git and must not be committed.
