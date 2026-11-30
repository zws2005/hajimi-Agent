# Tool Memory State

This directory contains `.dsh` Tool Experience Memory files.

- One `.dsh` file represents one tool.
- Runtime experience is written by `ToolExperienceMemoryPlugin`.
- Provider selection, API keys and credentials remain in `.env`.
- `.dsh` files must not contain secrets, cookies or complete web content.

Current tool files:

- `tools/web_search.dsh`
- `tools/web_fetch.dsh`
- `tools/crawl_url.dsh`

The memory plugin is not implemented yet, so these files are valid initial
state documents but are not currently updated during tool execution.
