# Upgrading the MCP adapter

[Install the current package](../README.md#install). Keep only one MCP adapter entry in Pi settings.

macOS, Linux, and Android/Termux are actively tested. Windows (`win32`) is supported on a best-effort basis and is not tested in CI. If you encounter a Windows issue, please [file an issue](https://github.com/fitchmultz/pi-mcp-adapter/issues) or open a PR.

## Current 8.0.x defaults and behavior changes

- Default `toolPrefix` changes from `"server"` (`<server>_<tool>`) to `"mcp"` (`mcp__<server>__<tool>`), matching Pi's built-in MCP naming and fixing the previous single-underscore `mcp__<server>_<tool>` separator. Set `settings.toolPrefix: "server"` to preserve the previous `<server>_<tool>` naming convention (or `"short"` / `"none"` for shorter or unprefixed names). Existing `includeTools`, `excludeTools`, `approveTools`, and gateway `call`/`describe` calls continue resolving legacy `<server>_<tool>`, `mcp__<server>_<tool>`, and unambiguous bare `<tool>` names. Direct tool names and `codemode` `tools.<flat_name>` references now use `mcp__<server>__<tool>` by default, are sanitized to `[A-Za-z0-9_-]`, and cap at 64 characters with a deterministic hash suffix.
- Gateway `mcp({ action: "search" })` now defaults `includeSchemas` to `false` and returns compact single-line summaries (~140 characters). Pass `includeSchemas: true` when you want full JSON Schema objects in search results, or use `mcp({ action: "describe", tool: "..." })` for a single tool.
- Direct and deferred catalog MCP tools in Pi `codemode` now match Pi's built-in MCP extension: `await tools.<flat_name>(args)` always resolves to the untruncated `CallToolResult` object (`{ content, structuredContent?, isError? }` with `_meta` stripped) rather than display text (for schema-less tools) or bare `structuredContent` / `mcpAdapter` omission receipts (for schema-ful tools). Update scripts that previously treated schema-less direct tool calls as strings (`res.split(...)` -> `res.content[0].text.split(...)`) or read top-level fields off schema-ful direct tool calls (`res.rows` -> `res.structuredContent.rows`). Non-provider direct-tool failures (such as `approval_required`, `auth_required`, or `server_disabled`) now reject with an `Error` in codemode.
- Model-facing tool results omit `structuredContent` only when a `content` text block already serializes an equal JSON value, eliminating duplicate JSON output from spec-compliant servers while still rendering non-duplicate `structuredContent` alongside summary or media blocks (subject to the 50 KiB / 2,000-line output guard). `structuredContent` remains intact in codemode `CallToolResult` values and retained `resultRef` artifacts.

## URL-scoped OAuth credentials

OAuth storage keys include the configured server name and exact URL. Existing name-only entries in the current credential service are imported automatically only when their stored URL matches. The adapter verifies the scoped copy before removing the matching source. An existing scoped login wins, and records with missing or different URLs stay untouched. Logout removes only that name and URL's login and matching automatic-import sources.

## Upgrading from 8.0.34

Releases after 8.0.34 remove `mcp_script`, the bundled `mcp-scripting` skill, the `scriptMode` setting, and the `defaultScriptTimeoutMs` factory option. Use Pi's `codemode` tool for loops and dependent calls: its scripts call deferred typed tools directly and reach gateway actions, including `read-result` and `read-resource`, through `tools.mcp`. The adapter ignores a leftover `scriptMode` setting and no longer reads `defaultScriptTimeoutMs`; remove both. A package entry that hid the skill with `"skills": []` keeps working.

## Upgrading from 8.0.33 or earlier

8.0.34 removes `mcp_search`. Pi's native `tool_search` loads deferred typed tools, Pi's transcript decides which loaded tools a branch declares, and the adapter no longer writes `mcp-tool-selection` session entries (existing entries are ignored). The `mcp` gateway is active whenever it is registered; `disableProxyTool` still hides it once configured pins are available. The adapter activates a registered `tool_search` when it registers deferred tools, unless the branch recorded removing it. Catalog tools that a server drops are re-registered hidden, and a tool that loses its pin leaves the active set. A pin you deselect stays off when the branch resumes or its server drops and restores the tool, unless the session's tool selection names it.

## Installations from before v5

The current adapter no longer copies pre-v5 config or credentials. Re-add your servers using [the current config paths](reference.md#file-layout) and sign in again. Old files and credentials are left untouched.
