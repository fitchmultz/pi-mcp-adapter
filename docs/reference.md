# MCP adapter reference

For installation and a first task, start with the [README](../README.md). This guide keeps the complete configuration, tool API, and integration details in one place.

- [First run](#what-happens-on-first-run) and [quick start](#quick-start)
- [Config files](#file-layout), [server options](#server-options), and [settings](#settings)
- [SDK configuration](#sdk-configuration), [call capture](#execution-checkpoints-and-call-capture), and [runtime status](#runtime-status-snapshots)
- [Transport behavior and retry safety](#transport-compatibility)
- [Approvals](#tool-approval), [output/readback](#output-guard), and [multi-call work](#multi-call-work)
- [Typed discovery and pins](#typed-discovery-and-pinned-tools), [skills](#mcp-skills), [resources](#mcp-resources), [prompts](#mcp-prompts), [elicitation](#mcp-elicitation), and [Apps](#mcp-ui-integration)
- [Gateway actions](#usage), [slash commands](#commands), and [limits](#limitations)

## Requirements

Use Pi 1.9.0 or later. Node.js 26.13.1+ is tested and supported. The package's `engines.node` range does not block installing on Node 24, but Node 24 has no support guarantee and is not tested in CI.

macOS, Linux, and Android/Termux are actively tested. Windows (`win32`) is supported on a best-effort basis and is not tested in CI. If you encounter a Windows issue, please [file an issue](https://github.com/fitchmultz/pi-mcp-adapter/issues) or open a PR.

Cache, config and onboarding writes and persistent OAuth credential operations use Node's built-in [`node:sqlite`](https://nodejs.org/docs/latest-v26.x/api/sqlite.html) module for cross-process locking. It is a release candidate in Node 26. These operations require it to be enabled, without `--no-experimental-sqlite`.

Credential readers share locks with other readers; writers exclude readers and other writers. Contended credential locks wait up to 2.5 seconds asynchronously on the SQLite lock before failing closed with a busy-storage message; cache, config, and onboarding locks fail immediately when busy. A busy cache logs a not-saved warning without aborting server startup or binary resolution. Pending metadata stays with the adapter state for the next normal save opportunity. Other cache I/O errors still propagate.

Config and onboarding writers hold a lock across the fresh read, update and write. A busy writer fails before changing the file; retry after the other writer finishes. Their persistent sidecar is `<file-path>.lock.sqlite`, including for CLI and standalone example config writes. Scaffolding a project config never replaces an existing `.mcp.json`.

Lock databases remain on disk. Do not remove or replace them while an adapter process may use them.

Lock databases require a filesystem with working [SQLite locks](https://www.sqlite.org/lockingv3.html). They use SQLite's default rollback-journal mode, where an exclusive transaction excludes readers. Do not change them to WAL mode, which permits readers during a write transaction. Network filesystems may not provide reliable locking.

## What happens on first run

The adapter reads standard MCP files automatically. No extra setup needed if you already have them.

| You already have...                                                                | What happens                                                                                                                                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.mcp.json` or `~/.config/mcp/mcp.json`                                            | Pi uses it immediately. The first time you open `/mcp`, you'll see a short heads-up explaining which file Pi detected and that Pi only writes adapter-specific overrides to its own files. |
| Host-specific configs (Cursor, Claude Code, Codex, etc.) but no standard MCP files | Run `/mcp setup` to adopt those host configs into Pi. The setup flow shows exactly what it found, lets you pick which ones to import, and previews the exact file changes before writing.  |
| Nothing configured yet                                                             | Run `/mcp setup` to scaffold a minimal `.mcp.json`, add a curated known server, quick-add RepoPrompt, or inspect what the adapter discovered on your machine.                              |

After `pi install npm:@fitchmultz/pi-mcp-adapter`, you can preview missing host config imports in the terminal, then add them:

```sh
npx --package @fitchmultz/pi-mcp-adapter fitch-mcp-adapter init --dry-run
npx --package @fitchmultz/pi-mcp-adapter fitch-mcp-adapter init
```

If you installed the package globally with npm, use `fitch-mcp-adapter init --dry-run` and `fitch-mcp-adapter init`. The helper writes to `~/.pi/agent/fitch-mcp-adapter/mcp.json` (or `$PI_CODING_AGENT_DIR/fitch-mcp-adapter/mcp.json` when set).

## Quick Start

Install with `pi install npm:@fitchmultz/pi-mcp-adapter` or `pi install git:github.com/fitchmultz/pi-mcp-adapter`. Restart Pi after installation.

Preferred project config: `.mcp.json`

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp"]
    }
  }
}
```

Preferred user-global shared config: `~/.config/mcp/mcp.json`. Pi also reads the tool-agnostic global paths `~/.agents/mcp.json` and `~/.agents/mcp/mcp.json`.

Pi also reads Pi-owned override files for settings and host-specific compatibility:

- `<Pi agent dir>/fitch-mcp-adapter/mcp.json` — adapter global override (`~/.pi/agent/fitch-mcp-adapter/mcp.json` by default)
- `.pi/fitch-mcp-adapter/mcp.json` — adapter project override

Pi does not load host-specific configs by default. Use `/mcp setup` to choose which ones to import. To add all missing explicit imports and enable fallback discovery, run:

```sh
npx --package @fitchmultz/pi-mcp-adapter fitch-mcp-adapter init --discover-host-configs
```

For fallback discovery alone, set `settings.hostConfigDiscovery` to `"on"` directly (default: `"off"`). Shared and Pi-owned configs take precedence over fallback results. Discovery reports source paths, provenance, and same-name conflicts; it never writes to external host files or silently launches commands from them.

The adapter also reads Pi's native global (`<Pi agent dir>/mcp.json`) and project (`.pi/mcp.json`, once the project is trusted) configs read-only, as well as servers registered by other Pi extensions via `pi.registerMcpServer()`. It translates native Pi fields (`description`, `enabled`, `exposure`, `toolExposure` including mixed hidden-wildcard and exact-visible rules, `timeout`, `protocol`, stdio `~/` / relative `cwd`, and OAuth fields including strict `clientRegistration: "cimd"` without DCR fallback) into adapter behavior while keeping adapter writes in Pi-owned override files (`<Pi agent dir>/fitch-mcp-adapter/mcp.json` and `.pi/fitch-mcp-adapter/mcp.json`). In the Pi CLI, registering `/mcp` replaces Pi's built-in MCP extension automatically; in SDK hosts that explicitly load Pi's `createMcpExtension()` alongside the adapter, the adapter detects the coexisting MCP extension and skips both native Pi config files and extension-registered servers so servers are never started twice. Invalid entries in native Pi configs warn and are skipped individually. On `mcp_servers_change`, newly registered or updated extension servers connect and unregistered servers disconnect without disrupting unrelated config servers.

Project config files (`.mcp.json`, `.pi/mcp.json`, and `.pi/fitch-mcp-adapter/mcp.json`) are discovered inside a Git repository by walking upward from the session working directory to the nearest `.git` root (stopping before the home directory), with an explicit file in the current directory taking precedence over ancestors. Outside a Git repository, only the current working directory is checked so ancestor directories like `/tmp` are never read or modified.

Precedence is (later entries win):

0. Extension-registered servers from `pi.registerMcpServer()` (lowest precedence relative to file configs; override-only adapter entries still layer on top)
1. `~/.config/mcp/mcp.json`
2. `~/.agents/mcp.json`
3. `~/.agents/mcp/mcp.json`
4. `<Pi agent dir>/mcp.json` (read-only native Pi global config)
5. `<Pi agent dir>/fitch-mcp-adapter/mcp.json`
6. `.mcp.json`
7. `.pi/mcp.json` (read-only native Pi project config)
8. `.pi/fitch-mcp-adapter/mcp.json`

If a higher-precedence config changes a stdio server's `command`, `args`, or `cwd`, it must explicitly supply any `env` values that the new process needs; the previous definition's `env` is not inherited. An OpenCode `environment` override also replaces the previous map rather than merging its keys.

Project layers and project-local host imports are read only after Pi marks the project trusted. Until then, the adapter uses global configuration only, does not start project-defined servers, and blocks project configuration panels and writes. When `pi-change-working-dir` selects another directory, MCP tools and prompt commands check that project's trust. For SDK sessions using Pi's standard session layout, the adapter reads trust from the session's agent directory. With in-memory sessions or an unrecognized storage layout, it uses Pi's process-default agent directory.

`/mcp disable <server>` and `/mcp enable <server>` apply live in the active session immediately—disconnecting and unloading tools on disable, or connecting and registering tools on enable—while persisting only the `disabled` field in the project-local `.pi/fitch-mcp-adapter/mcp.json` (the highest-precedence Pi layer). Enabling removes the project flag when lower layers are enabled, or writes `false` when needed to override a disabled lower source. This applies even when the effective server came from a shared global/project file, an imported host config, or `configPath`; the source file is never rewritten and credentials are never copied. The manual equivalent is to add `{ "disabled": true }` to a server in any normal MCP config and run `/mcp reload` or `/reload`. Supplied in-memory `createMcpAdapter({ config })` configurations are isolated and do not read or write this project override; the commands are unavailable in that mode.

Servers are **lazy by default**. Cached tool descriptors register as deferred Pi tools without a live connection. Pi's native `tool_search` loads the tools relevant to a task:

```js
tool_search({ query: "take screenshot" });
```

The loaded tools become available with their full argument schemas on the next model request. The agent then calls the chosen typed tool normally. `codemode` scripts can call any registered catalog tool without loading it first. The adapter activates `tool_search` for deferred tools and `codemode` for codemode-only tools once per session start or tree navigation. Both respect host allowlists and removals recorded on the current branch.

On Fitch Pi, the adapter also respects `-name` exclusions and tools you turned off before the next prompt recorded the change. This applies to `tool_search`, `codemode`, and pinned MCP tools across reloads and working-session restores. You can turn them back on explicitly or pin an MCP tool again in `/mcp`.

When `tool_search` reports a full tool name such as `mcp__chrome_devtools__take_screenshot` as unknown, the adapter checks whether its prefix identifies one enabled server with an undiscovered catalog. If so, it names the server and shows how to connect it when the gateway is available. Discovery uses the current session’s catalog, even if another session has since saved that server’s tools to the shared cache. If the gateway is deferred, search for `mcp` by name first. Follow the result: call `mcp` directly if loaded, or use `await tools.mcp(...)` in `codemode` if returned inline.

The `mcp` gateway is active whenever it is registered. Use it for resources, authentication, UI messages, saved-result readback, fallback calls, and for discovering a server whose catalog is not cached yet:

```js
mcp({ action: "connect", server: "chrome-devtools" });
mcp({ action: "search", query: "take screenshot", server: "chrome-devtools" });
mcp({ action: "describe", tool: "mcp__chrome_devtools__take_screenshot" });
mcp({ action: "call", tool: "mcp__chrome_devtools__take_screenshot", args: { format: "png" } });
```

Gateway search defaults to compact summaries (`includeSchemas: false`); pass `includeSchemas: true` or call `describe` for full schemas. All paths preserve the same authentication, approval, and call-capture behavior.

## Config

### File Layout

Use the shared MCP files when you want one setup to work across hosts, and Pi-owned files when you need Pi-specific overrides or settings.

| File                                        | Purpose                                           |
| ------------------------------------------- | ------------------------------------------------- |
| `~/.config/mcp/mcp.json`                    | User-global shared MCP config                     |
| `~/.agents/mcp.json`                        | User-global tool-agnostic MCP config              |
| `~/.agents/mcp/mcp.json`                    | User-global tool-agnostic MCP config              |
| `<Pi agent dir>/mcp.json`                   | User-global native Pi MCP config (read-only)      |
| `.mcp.json`                                 | Project-local shared MCP config                   |
| `.pi/mcp.json`                              | Project-local native Pi MCP config (read-only)    |
| `<Pi agent dir>/fitch-mcp-adapter/mcp.json` | Adapter global override and compatibility imports |
| `.pi/fitch-mcp-adapter/mcp.json`            | Adapter project override and `directTools` pins   |

The Pi agent dir defaults to `~/.pi/agent` and honors `PI_CODING_AGENT_DIR`. The owned `fitch-mcp-adapter/` root also contains `mcp-cache.json`, `mcp-onboarding.json`, and `mcp-npx-cache.json`. Old plaintext `mcp-oauth/` records from earlier versions are neither imported nor deleted.

To switch a shared HTTP server to stdio in Pi, set `command` in the higher-priority file. The override drops the inherited URL and its credentials. A `url` of `null`, `""`, or only whitespace also clears an inherited URL. Do not set both a nonblank `url` and a `command` in the same entry.

For shared global, shared project (`.mcp.json`), native Pi, and imported servers, Pi saves `directTools` selections exclusively in its own override files (`<Pi agent dir>/fitch-mcp-adapter/mcp.json` for user-global/imported servers and `.pi/fitch-mcp-adapter/mcp.json` for project servers), never mutating shared `.mcp.json` or copying connection details or credentials from the source file.

### SDK configuration

Use `createMcpAdapter` when an SDK or server integration already owns its MCP configuration:

```ts
import { createMcpAdapter } from "@fitchmultz/pi-mcp-adapter";

const extension = createMcpAdapter({
  config: {
    mcpServers: {
      docs: {
        url: "https://mcp.example.com/mcp",
        lifecycle: "eager",
      },
    },
  },
});

// Register `extension` with the host SDK.
```

The package exports compiled ESM and declarations from `dist/`, so a standalone Node process can import it directly. The `/runtime` and `/durable` entry points type-check with Node globals alone, without Pi peers or the TypeScript DOM library.

A supplied `config` is a complete, isolated snapshot. It is not merged with files, imports, global config, project config, or `--mcp-config`, and it is never mutated. Each adapter factory and session receives its own clone, so separate integrations can use different servers and settings safely. In this mode, server status, reconnect, explicit `/mcp-auth <server>`, proxy calls, and direct tools continue to work; setup and no-argument auth/status panels report the limitation instead of discovering or writing ambient config.

With `configPath` and no `config`, the adapter keeps normal file merge behavior, and that path takes precedence over argv and `--mcp-config`. The default export keeps the normal file-based behavior.

Set `createMcpAdapter({ outputDirectory: "/workspace/internal/mcp-output" })` to keep oversized tool/resource text and raw MCP JSON beneath a host-owned directory. The directory is created on the first spill; each file still uses a random subdirectory/name. Spill files use mode `0600` and directories use `0700` on POSIX; on Windows, privacy depends on the destination directory's ACL. Relative paths resolve from the process working directory when written; prefer an absolute path for hosts that change directories. This runtime option works with either configuration mode and does not change live results, output limits, or cleanup. The host owns retention, access, and any redaction of saved copies; files may contain sensitive data. Omitting it keeps the system temp directory.

### Runtime subpath

Standalone Node services that manage MCP connections outside a Pi host runtime can import `@fitchmultz/pi-mcp-adapter/runtime`:

```ts
import {
  authenticate,
  completeAuthFromInput,
  createOAuthRuntime,
  getMcpDiscoverySummary,
  getServerProvenance,
  loadMcpConfig,
  McpServerManager,
  removeAuth,
  shutdownOAuth,
  startAuth,
  supportsOAuth,
  type AuthenticateOptions,
  type AuthIdentity,
  type AuthStatus,
  type McpOAuthRuntime,
  type ServerConnection,
} from "@fitchmultz/pi-mcp-adapter/runtime";

const runtime = createOAuthRuntime();
const manager = new McpServerManager(process.cwd());
manager.setOAuthRuntime(runtime);
```

`new McpServerManager(defaultCwd)` sets the default working directory for spawned stdio servers and relative trace files. Callers own the OAuth runtime lifecycle: create a runtime with `createOAuthRuntime()`, pass it explicitly via `AuthenticateOptions.runtime` (and `manager.setOAuthRuntime(runtime)` for managed connections; there is no shared default runtime), and close it with `await shutdownOAuth(runtime)` alongside `await manager.closeAll()`.

### Session configuration

Use `createMcpAdapter({ transformConfig: (config, ctx) => ... })` to add session-specific servers or settings in memory. The synchronous hook runs once per `session_start`, including reloads and new sessions, after normal config merging and project trust checks, before tool/metadata registration and initialization. It receives a fresh config clone and the current `ExtensionContext`; its result is cloned for session ownership. No config files are rewritten. Without an explicit `config`, normal status, setup, disable/enable, and auth panels remain available. With `config`, the hook transforms that isolated snapshot and its panel limitations still apply.

```ts
const extension = createMcpAdapter({
  transformConfig(config, ctx) {
    config.mcpServers.session = {
      command: "my-mcp-server",
      lifecycle: "lazy",
      env: { SESSION_ID: ctx.sessionManager.getSessionId() },
    };
    config.settings = { ...config.settings, autoAuth: false };
    return config;
  },
});
```

Hosts that share a server within a root session can supply their root-session ID in `env` instead. Load this factory instead of also loading the default adapter.

### Execution checkpoints and call capture

`createMcpAdapter({ beforeExecute: async (toolCallId, ctx, operation) => { ... } })` lets a host finish its workspace/native-session checkpoint before the next MCP action. For direct tools and actual `mcp` calls, it runs after target resolution, connection, approval and UI preparation but **before dispatch** and `onToolCall` capture. The callback receives the native Pi call ID and that invocation's `ExtensionContext`, with its caller/owner cancellation signal in `ctx.signal`. Pass it to checkpoint I/O and throw if the checkpoint cannot complete. Rejection prevents that call: direct and gateway execution throws. Existing two-argument callbacks remain supported.

The optional `McpOperationContext` (exported from the package and `/types`) carries the same `server`, `tool`, resolved `args`, optional `annotations`/`resourceUri`, and call ID as the native before event, plus `annotationsTrusted`. Live connection annotations take precedence over frozen direct-tool hints, including when live hints are absent. `annotationsTrusted` reports only the existing server `retryOnTransportFailure: true` opt-in; it is not a new permission or configuration gate. No server configuration, headers, credentials, or SDK clients are exposed. Non-call proxy modes (including status, discovery, connect and auth actions) still invoke the callback without an operation; unresolved or denied tool calls do not dispatch.

A host can skip an expensive before-effect save for a native resource read (`operation.resourceUri`) or for `operation.annotationsTrusted && operation.annotations?.readOnlyHint === true`. Missing/false hints and `idempotentHint: true` alone are not read-only: an idempotent write still changes state. Keep unknown operations conservative and retain original intent/outcome capture. The adapter does not choose the host's save policy.

Supplying `beforeExecute` marks the adapter's tools `executionMode: "sequential"`, so Pi finishes earlier sibling tools before entering this boundary. Omitting it keeps normal scheduling. It does not join detached writers or implement checkpoint storage. The host still owns coherent capture and a final completion checkpoint. These callbacks do not change request timeout defaults.

`createMcpAdapter({ onToolCall: async (event) => { ... } })` supplies one optional, session-scoped callback for `mcp` and direct tool calls. Load this factory instead of also loading the default adapter. The callback is passed directly, so separate Pi/Jiti module instances do not need to share a singleton or event bus.

`McpToolCallEvent` (exported from `@fitchmultz/pi-mcp-adapter/types`) contains `server`, `tool`, the actual resolved `args`, optional SDK `annotations` and `resourceUri`, and a caller/owner cancellation `signal` (per-request `requestTimeoutMs` wire timeouts are enforced by the MCP SDK rather than aborting `event.signal`, and surface as an `after` error plus `ambiguous_outcome` readback guidance for dispatched tool calls). `toolCallId` is the native Pi call ID. It is correlation only, not a provider idempotency key.

- `phase: "before"`: awaited after approval, before dispatch. Rejection prevents the call.
- `phase: "after"`: contains either the raw `result` (including MCP error results) or the thrown `error`. Awaited before delivering the outcome to Pi. It runs once after native recovery/retry settles, not once per HTTP subrequest. Output spill files are written **after** this callback; they are complete when the tool call resolves, not at the after event.
- Capture failure returns `call_capture_failed` with the original event, excluding `signal`, in `details.recovery`. A completed result stays there; the adapter never repeats it. Cancellation remains `aborted`.

The two callbacks serve different boundaries: `beforeExecute` saves completed workspace writes; `onToolCall` captures the resolved operation and its raw outcome. The host owns `pi.appendEntry()` and the awaited checkpoint of that same native JSONL. Exclude `signal`, serialize thrown errors explicitly, redact sensitive checkpoint bytes, and honor the signal and session/attempt fence. `pi.appendEntry()` alone only persists locally; `pi.events.emit()` is not an awaited barrier. Custom entries do not enter model context automatically: the host must provide truthful recovered results or readback instructions when resuming. The adapter stores no separate transcript or receipts, does not replay calls, and does not invent provider operation keys.

### Runtime shutdown, managed restarts, and working-directory changes

Pi owns session replacement and emits `session_shutdown`. The adapter aborts outgoing activity before awaiting cleanup, closes owned connections, health watchers, OAuth callbacks and UI servers, and reports persistence/cleanup failures. Open approval, sampling and elicitation dialogs are bound to the runtime's session signal, so shutdown dismisses them instead of waiting for an answer; the cancelled dialog replies `cancel`. Actual sampling/elicitation and native send/auth tails remain owned through settlement, even when a public request has already been cancelled. Unfinished callbacks prevent idle connection closure; final shutdown joins transport work. Pending `beforeExecute`/`onToolCall` promises prevent a clean-shutdown success claim. No detached work is declared finished merely because the agent settled.

For Pi's managed restarts (`/restart` and `restartWhenStale`), the adapter listens to `working_session_save`: while the save hold signal is active, tool-surface mutations (`registerTool` and `setActiveTools`) are deferred and flushed safely once the signal aborts, and active OAuth flows, in-flight MCP requests, and running scripts are reported as save blockers. The adapter also registers a fallback `pi.registerToolRenderer` so resumed sessions render persisted MCP tool cards cleanly before servers reconnect.

When the session working directory changes (`before_agent_start`, mid-turn MCP tool execution, or `/mcp` / `/mcp-auth` slash commands observing a new `ctx.cwd` or an active `pi-change-working-dir:resolve-execution-cwd` override), the adapter reconciles configuration differentially per server rather than tearing down the session. Unaffected global servers keep their live connections, metadata, session approvals, and open UI sessions. The adapter reconnects live servers when their resolved connection settings or effective stdio working directory change, or when the effective request policy (`sampling`, `samplingAutoApprove`, or `elicitation`) changes. Removed servers disconnect, and stale project prompt slash commands stop resolving immediately.

During live reconciliation, `settings.freezeDirectTools: true` preserves the frozen direct tools and `<mcp_servers>` prompt snapshot when the effective MCP configuration, config path, metadata cache eligibility, and server scopes and default working directories are unchanged. If those inputs change, the adapter rebuilds the snapshot for the new context and freezes it again if the setting is still enabled.

Each MCP invocation uses the same execution directory from start to finish. A directory-owner error stops the invocation and reports the error. A selected directory other than the launch directory loads project MCP configuration only if Pi's trust store marks the selected directory trusted.

### Runtime status snapshots

Extensions can subscribe to the adapter's versioned shared event-bus channel instead of parsing `/mcp` or `mcp({ action: "status" })` output:

```ts
import { MCP_STATUS_EVENT, type McpStatusSnapshot } from "@fitchmultz/pi-mcp-adapter";

pi.events.on(MCP_STATUS_EVENT, (snapshot) => {
  const status = snapshot as McpStatusSnapshot;
  // status.servers contains connected, cached, failed, needs-auth,
  // not-connected, or disabled entries.
});
```

`MCP_STATUS_EVENT` is `fitch-mcp-adapter/status/v1`. Importing `@fitchmultz/pi-mcp-adapter/types` exports this constant, `isToolAllowed`, UI stream method constants, and TypeScript contracts without eagerly loading `zod`. The snapshot is read-only machine-readable data with copied per-server entries. It includes `totalTools`, `totalResources`, `connectedCount`, and `disabledCount` (plus `totalSkills` when verified skills are present); each server includes `name`, `status`, `toolCount`, and `disabled`, with `resourceCount` when known, `skillCount` when positive, `catalogKnown` indicating whether discovery has completed, and `failedAgoSeconds` only for an active failure. An unknown catalog is not a confirmed zero-tool server. Reading status never connects a lazy server, starts authentication, or exposes SDK clients, transports, credentials, or server definitions. An initial snapshot is emitted after initialization, updates are emitted for status and metadata changes, and an empty snapshot is emitted when the session shuts down.

In the configuration examples below, `30000` is illustrative only. If `requestTimeoutMs` is omitted or set to `<= 0`, the MCP SDK default timeout (60 seconds) is used. Tool calls and resource reads enable SDK `resetTimeoutOnProgress`, so servers sending `notifications/progress` keep long-running requests alive across the timeout window and stream sanitized single-line progress updates to Pi's tool UI (alongside `Connecting to <server>…` and `Authenticating with <server>…` phase updates). Pre-dispatch session recovery, automatic OAuth flows, and modern multi-round-trip `input_required` fulfillment (elicitation and sampling) are not capped by `requestTimeoutMs`; they obey caller cancellation and their own auth or per-leg timeouts. On legacy servers that hold a single `tools/call` open during server-to-client elicitation or sampling without sending `notifications/progress`, the SDK's per-request timer still applies unless `requestTimeoutMs` is raised.

### Transport compatibility

The adapter uses official split MCP SDK 2.6.0. HTTP connections automatically negotiate protocol `2026-07-28` and fall back to older revisions using the SDK's native rules. Successful HTTP negotiations cache SDK `PriorDiscovery` verdicts in memory and `mcp-cache.json` (24-hour TTL for legacy verdicts so upgraded servers are re-probed; 7-day TTL for modern verdicts, invalidated automatically on failure, logout, or explicit reconnect) to skip redundant `server/discover` round trips on repeat connects. The SDK generates protocol metadata, method/name headers, and schema-driven `Mcp-Param-*` headers. Modern HTTP supports streamed POST responses without opening a legacy standalone GET stream. Catalog `list_changed` notifications are debounced (250 ms) before refreshing, and unexpected remote drops on modern subscription streams trigger bounded re-subscription. Deprecated SSE is tried only when the Streamable HTTP handshake rejects the endpoint with HTTP 404, 405, 406, or 415—not after a timeout, network failure, or authentication failure.

Native catalog discovery follows changing pages even when their opaque cursor repeats. Catalogs exceeding 1,024 pages fail explicitly instead of publishing a partial list or walking indefinitely; this also bounds automatic catalog refreshes.

In the adapter configuration, set `protocolVersion: "legacy"` for known legacy servers. Use it for servers that answer `server/discover` with an HTTP 200 JSON-RPC error whose `id` is `null`, which the SDK cannot negotiate. To pin a specific revision, use `"2025-11-25"` (session-based) or `"2026-07-28"` (stateless, with no legacy fallback). Stdio and Unix sockets use the legacy handshake by default. In adapter configuration, explicit `protocolVersion: "auto"` on stdio uses the SDK's disposable probe process before starting the session process, except for non-debug browser-OAuth `mcp-remote` invocations, which negotiate in place so the adapter can inspect piped stderr for sign-in prompts.

Pi's native `.pi/mcp.json` accepts `"auto"` and `"2026-07-28"` in its `protocol` field. When the adapter reads a native config, `"auto"` uses SDK negotiation over HTTP and starts stdio with the legacy `initialize` handshake in one process. Set `"2026-07-28"` for a native stdio server that requires stateless discovery.

```json
{
  "mcpServers": {
    "modern": { "url": "https://mcp.example.com/mcp" },
    "older": { "url": "https://legacy.example.com/mcp", "protocolVersion": "legacy" },
    "read-only": { "url": "https://reports.example.com/mcp", "retryOnTransportFailure": true }
  }
}
```

`retryOnTransportFailure` is off by default. Enabling it trusts the configured server's explicit `readOnlyHint: true` or `idempotentHint: true` tool annotations for at most one new `callTool` request on the same modern HTTP client. Annotations are retained in live/cached metadata and describe output; the live catalog takes precedence over frozen direct-tool metadata. Eligible failures are a rejected tool POST fetch before response headers arrive, an HTTP 5xx tool response without a JSON-RPC error, or an SSE response body disconnecting before its JSON-RPC response arrives. The first attempt may already have run. Fresh SDK request IDs are not idempotency keys.

Unknown or non-idempotent tools remain callable but are never automatically redispatched after those failures. An unresolved transport failure, interrupted JSON response body, closed connection, or cancellation/deadline while a dispatched tool request awaits its response returns internal `ambiguous_outcome` details with server/tool/call identity and readback instructions. Use the original saved arguments and the provider's supported operation/resource identity to read the prior result, then continue the remaining work; do not blindly repeat a write. Missing annotations are not permission denial. Confirmed pre-dispatch legacy-session and authentication recovery remain available.

A broken SSE body fails only the affected request, even when retries are disabled. Completed responses and later stream notifications remain intact. Native SSE resumption stays SDK-owned: a server-provided event ID lets the SDK resume the existing stream before any adapter retry.

This transport-failure option does not retry OAuth failures, JSON-RPC errors, tool error results, invalid responses, closed connections, cancellation, or expired deadlines. Permission recovery uses the separate existing `autoAuth` gate, not this option. JSON response-body failures, clean SSE endings without a response, and streams that merely stop making progress are not replayed. Same-client modern transport retries share the remaining inactivity budget when no progress has arrived, modern retry never stacks with legacy expired-session recovery, and active `notifications/progress` resets the SDK per-request timer. Native header-schema refresh and multi-round-trip input handling remain SDK-owned.

### Server Options

```json
{
  "mcpServers": {
    "my-server": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp"],
      "lifecycle": "lazy",
      "idleTimeout": 10,
      "requestTimeoutMs": 30000
    }
  }
}
```

| Field                                | Description                                                                                                                                                                                                                                                            |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `description`                        | Optional short human/model-readable summary of the server                                                                                                                                                                                                              |
| `command`                            | Executable for stdio transport; mutually exclusive with `url` and `socket`                                                                                                                                                                                             |
| `args`                               | Command arguments                                                                                                                                                                                                                                                      |
| `socket`                             | Explicit `rmcp-mux` Unix-domain socket path; supports `${VAR}`, `$env:VAR`, `{env:VAR}`, and `~` expansion and is mutually exclusive with `command` and `url`                                                                                                          |
| `env`                                | Environment variables; supports `${VAR}`, `$env:VAR`, and `{env:VAR}` interpolation. A value beginning with `!` runs a command when the stdio server connects; use `!!` for a literal leading `!`.                                                                     |
| `cwd`                                | Working directory; supports `${VAR}`, `$env:VAR`, `{env:VAR}`, and `~` expansion                                                                                                                                                                                       |
| `protocolVersion`                    | `"auto"`, `"legacy"`, `"2025-11-25"`, or `"2026-07-28"`. HTTP defaults to `"auto"`; stdio and Unix sockets default to `"legacy"`.                                                                                                                                      |
| `retryOnTransportFailure`            | Trust explicit read-only/idempotent annotations for one modern transport retry (default: `false`); see [Transport compatibility](#transport-compatibility) before enabling.                                                                                            |
| `url`                                | HTTP endpoint (StreamableHTTP with SSE fallback); supports raw `${VAR}`, `$env:VAR`, and `{env:VAR}` interpolation, and missing URL variables fail before any request is sent                                                                                          |
| `headers`                            | HTTP headers; supports `${VAR}`, `$env:VAR`, and `{env:VAR}` interpolation. A value beginning with `!` runs a command when the HTTP server connects or OAuth authenticates; use `!!` for a literal leading `!`.                                                        |
| `auth`                               | `"bearer"`, `"oauth"`, or `false` to disable authentication for this server                                                                                                                                                                                            |
| `oauth`                              | OAuth configuration object, or `false` to explicitly disable OAuth for this server                                                                                                                                                                                     |
| `oauth.grantType`                    | `"authorization_code"` (default) or `"client_credentials"` for non-interactive machine auth                                                                                                                                                                            |
| `oauth.clientId`                     | Pre-registered OAuth client ID; takes priority over stored clients and automatic registration                                                                                                                                                                          |
| `oauth.clientSecret`                 | OAuth client secret for confidential clients; a value beginning with `!` runs a command when OAuth authenticates, while `!!` escapes a literal leading `!`                                                                                                             |
| `oauth.privateKeyJwt`                | Native private-key authentication: `privateKey` (PKCS#8 PEM, JWK object/JSON, environment or `!command` source), `algorithm`, optional `audience`, `lifetimeSeconds`, `claims`; requires a configured client ID or custom metadata document, not `clientSecret`        |
| `oauth.crossAppAccess`               | Native enterprise OIDC exchange: `idpUrl`, IdP `clientId`, `idToken`, optional IdP `clientSecret`; all support lazy environment/`!command` sources. Omit `grantType`.                                                                                                  |
| `oauth.scope`                        | Requested OAuth scopes                                                                                                                                                                                                                                                 |
| `oauth.redirectUri`                  | Exact localhost redirect URI for browser OAuth, including port and path, for providers that pre-register callbacks                                                                                                                                                     |
| `oauth.clientName`                   | Client display name advertised during dynamic registration                                                                                                                                                                                                             |
| `oauth.clientUri`                    | Client homepage URI advertised during dynamic registration                                                                                                                                                                                                             |
| `oauth.clientMetadataUrl`            | Custom HTTPS Client ID Metadata Document URL, or `false` to disable automatic CIMD for new registrations; supports environment interpolation                                                                                                                           |
| `oauth.clientRegistration`           | Browser client registration policy: `"auto"` (default: prefer CIMD when advertised, else DCR), `"dcr"` (disable automatic CIMD and use DCR), or `"cimd"` (require Client ID Metadata Document support and fail without falling back to DCR)                            |
| `oauth.skipIssuerMetadataValidation` | Skip only the authorization-server metadata issuer check for a known incompatible provider (default: `false`). Stored issuer and callback checks remain enforced.                                                                                                      |
| `bearerToken` / `bearerTokenEnv`     | Token or env var name; `bearerToken` supports `${VAR}`, `$env:VAR`, and `{env:VAR}` interpolation. A leading `!` in `bearerToken` runs a command when the HTTP server connects; use `!!` for a literal leading `!`.                                                    |
| `lifecycle`                          | `"lazy"` (default), `"eager"`, `"keep-alive"`, or `"lazy-keep-alive"`                                                                                                                                                                                                  |
| `idleTimeout`                        | Minutes before idle disconnect (overrides global)                                                                                                                                                                                                                      |
| `requestTimeoutMs`                   | Per-request wire inactivity timeout in milliseconds for live MCP calls (overrides global; if omitted or `<= 0`, the MCP SDK 60s default is used; reset on `notifications/progress`; does not cap pre-dispatch recovery, auto-auth, or modern `input_required` dialogs) |
| `exposeResources`                    | Make MCP resources available through resource listing/reading (default: true)                                                                                                                                                                                          |
| `exposeSkills`                       | Auto-discover and register verified SEP-2640 MCP skills from this server into Pi `resources_discover` when connected (default: `true`; requires global `settings.exposeSkills` to be enabled)                                                                          |
| `directTools`                        | `true`, `string[]`, or `false` — pin real tools into the initial active tool set                                                                                                                                                                                       |
| `toolPrefix`                         | Override global `settings.toolPrefix` for this server (`"mcp"` default, `"server"`, `"short"`, or `"none"`)                                                                                                                                                            |
| `includeTools`                       | `string[]` of tool names or glob patterns to expose (matches original names like `get_screenshot` and prefixed names like `figma_get_screenshot`; filters tools only, never resources)                                                                                 |
| `excludeTools`                       | `string[]` of tool names or glob patterns to hide (applied after `includeTools`; filters tools only, never resources)                                                                                                                                                  |
| `toolExposure`                       | Per-tool exposure map (`Record<string, "direct" \| "deferred" \| "codemode" \| "hidden">`, supporting `"*"` wildcards and exact visible overrides alongside hidden wildcards, matching native Pi `.pi/mcp.json`)                                                       |
| `approveTools`                       | `true`, an array of glob patterns, or `false` to require (or disable) interactive approval before matching MCP tool calls and resource reads; overrides global `settings.approveTools`                                                                                 |
| `uiViewer`                           | Override global `settings.uiViewer` for MCP App UI from this server (`"auto"`, `"browser"`, `"glimpse"`, or `"none"` to disable MCP App UI completely)                                                                                                                 |
| `uiToolConsent`                      | Override global `settings.uiToolConsent` for MCP App UI tool calls from this server (`"once-per-server"`, `"always"`, or `"never"`)                                                                                                                                    |
| `debug`                              | Show server stderr (default: false)                                                                                                                                                                                                                                    |
| `trace`                              | Enable metadata-only JSONL protocol tracing for this server; payloads, prompts, tool arguments/results, authorization data, and URLs are never persisted                                                                                                               |
| `disabled`                           | Keep the server visible in config and status, but prevent connections, authentication, tools, and resource calls (only literal `true` disables it)                                                                                                                     |

For pre-registered browser OAuth clients, set `oauth.redirectUri` to the exact callback registered with the provider, for example `"http://localhost:3118/callback"`. Dynamic clients normally omit it and use a lazy OS-assigned localhost callback port.

Secret values in `headers`, `bearerToken`, `oauth.clientSecret`, `oauth.privateKeyJwt.privateKey`, `oauth.crossAppAccess` fields, and stdio `env` may use a leading `!command` to obtain their value asynchronously at connection or authentication time (resolving multiple entries concurrently without blocking the event loop). The command runs with stdin and stderr suppressed, stdout is limited to 1 MiB and trimmed, and it must finish within 10 seconds with non-empty output; failures or cancellation terminate the child process and stop the connection or authentication flow. Commands are not run during OAuth discovery or while reading, merging, previewing, hashing, or rendering configuration. Use `!!` to escape a literal leading `!`; ordinary and escaped values retain environment interpolation.

### OAuth client registration

Eligible browser clients automatically use the [Fitch MCP Adapter client metadata document](https://fitchmultz.github.io/pi-mcp-adapter/client-metadata.json). The SDK keeps configured `clientId` and usable stored registrations first, then uses the document when the authorization server advertises `client_id_metadata_document_supported: true`. Under the default `oauth.clientRegistration: "auto"`, it falls back to dynamic client registration (DCR) if available. Set `oauth.clientRegistration: "cimd"` to require Client ID Metadata Document support and fail sign-in without falling back to DCR when the authorization server lacks CIMD support, or set `oauth.clientRegistration: "dcr"` (or `oauth.clientMetadataUrl: false`) to disable automatic CIMD for new registrations. An authorization server rejecting or failing to fetch a document does **not** guarantee a fallback to DCR.

The shared public identity covers `/callback` on HTTP `localhost`, `127.0.0.1`, or `[::1]`, with a variable loopback port. Normal callbacks still use an OS-assigned port. A different `clientName`, `clientUri`, callback path or query keeps DCR; explicitly matching identity values remain eligible. Set `oauth.clientMetadataUrl` to your own document URL for a custom identity/callback, or `false` to opt out. Documents cannot use shared secrets; the shared browser identity is never used for `client_credentials`, cross-app or private-key authentication.

Changing this option does not replace a usable stored login. Saved CIMD registrations allow only a loopback-port change during browser auth; host, scheme, path, query and issuer bindings remain enforced. To deliberately register again, use `/mcp logout <server>`. An authorization-server issuer change still requires clearing credentials; it is not silently migrated. See [OAuth configuration](../OAUTH.md#client-registration-order) for details.

### Private-key OAuth

Use `oauth.privateKeyJwt` with an existing registered client ID, or a custom metadata document containing the matching public verification key:

```json
{
  "url": "https://api.example.com/mcp",
  "oauth": {
    "grantType": "client_credentials",
    "clientId": "registered-service-client",
    "privateKeyJwt": {
      "privateKey": "${MCP_PRIVATE_KEY}",
      "algorithm": "ES256"
    }
  }
}
```

The SDK signs a fresh assertion for each token request. Keys are resolved at authentication time, never cached or added to the credential store. PEM strings must be PKCS#8 with an RS/PS/ES algorithm; EdDSA / Ed25519 use a JWK. `!command` may return PEM or JWK JSON. The same hook authenticates browser code and refresh requests when `grantType` is omitted. No keys are generated, registered or hosted for you. See [private-key options and identity rules](../OAUTH.md#private-key-jwt) for details.

### Enterprise cross-app authorization

Use an existing enterprise OIDC ID token to obtain an MCP access token without opening an MCP browser flow:

```json
{
  "url": "https://api.example.com/mcp",
  "auth": "oauth",
  "oauth": {
    "clientId": "registered-mcp-client",
    "clientSecret": "${MCP_CLIENT_SECRET}",
    "crossAppAccess": {
      "idpUrl": "https://idp.example.com",
      "clientId": "registered-idp-client",
      "idToken": "!your-id-token-command",
      "clientSecret": "${IDP_CLIENT_SECRET}"
    }
  }
}
```

The nested credentials belong to the IdP, not the MCP authorization server. Omit `grantType`: this option selects the JWT-bearer grant. The SDK discovers both servers, exchanges the ID token for an ID-JAG (JWT authorization grant), then exchanges that grant for the MCP access token using the outer client identity. Public custom metadata documents and `privateKeyJwt` work instead of the outer shared secret. The shared browser identity is not eligible.

Initial enterprise sign-in, ID-token renewal, IdP client registration and keys remain user-managed. The token source is re-read when a new grant is needed; no IdP tokens, secrets or grants are added to storage. The IdP supports public or `client_secret_post` authentication, not IdP private-key JWT, SAML or a built-in login/refresh flow. Headless proxy/direct tools and manual auth use the same noninteractive path. See [cross-app configuration and limits](../OAUTH.md#enterprise-cross-app-authorization).

### Shared MCP processes with rmcp-mux

To share one stdio MCP server across Pi sessions, run it under [`rmcp-mux`](https://github.com/VetCoders/rmcp-mux) and point each session at the service socket:

```json
{
  "mcpServers": {
    "memory": {
      "socket": "~/.rmcp-servers/rmcp-mux/sockets/memory.sock"
    }
  }
}
```

The adapter owns only its client socket and closes that connection when the Pi runtime stops. `rmcp-mux` owns the server process, request routing, initialization cache, restart policy, client limits, and socket permissions. Start and configure the mux separately; the adapter never discovers, starts, adopts, or stops its daemon. A socket is an explicit trusted local endpoint, so do not point unrelated projects or users at a mux service unless its tools, state, credentials, and filesystem access are intended to be shared.

### Remote/headless OAuth

If Pi is running on a remote server and cannot open a local browser, start OAuth through the proxy tool. Persistent OAuth still requires an available OS credential store; see [Token Storage](../OAUTH.md#token-storage) for Linux store selection and persistence. The adapter fails closed instead of falling back to plaintext credentials when no OS credential store is available.

On Linux, if credential access fails because Pi inherited a revoked session keyring, the adapter uses a best-effort recovery path through `keyctl session - node <packaged helper>` so explicit re-authentication can write fresh credentials without killing a long-lived tmux server. This path requires `keyctl` and `node` on `PATH`; if no credential store can serve the operation, it still fails closed.

```js
mcp({ action: "auth-start", server: "linear-server" });
```

Open the returned authorization URL in an authenticated browser. This can be a headless browser that can reach Pi's localhost callback; the adapter does not open a browser for `auth-start`. After approval reaches the callback, complete the flow in the same Pi session without copying the callback URL or code:

```js
mcp({ action: "auth-complete", server: "linear-server" });
```

The validated callback stays in memory until explicit completion or the pending flow's five-minute timeout. Calling `auth-complete` before the callback arrives gives guidance and leaves the flow available. A denied callback reports failure without exchanging a code.

If the browser cannot reach Pi's callback (for example, Pi runs on a remote server), copy the full redirected localhost URL from the address bar even if the page fails to load:

```js
mcp({
  action: "auth-complete",
  server: "linear-server",
  args: { redirectUrl: "http://localhost:19876/callback?code=...&state=..." },
});
```

You can also pass only the `code` query parameter with `args: { code: "..." }`. Treat authorization URLs and codes as sensitive; they can grant access to the MCP server until the flow expires or completes. Callback state and issuer are checked before provider error text is displayed, as well as before code exchange.

New scope requirements are retained within the current runtime for the next permitted OAuth flow. URL-only servers also activate OAuth when their first protected catalog or tool is reached; valid saved tokens do not require another sign-in. Token scopes remain exactly what the authorization server issued. See [OAuth permission recovery](../OAUTH.md#newly-required-permissions) for consent, cancellation, and transport limits.

On Android/Termux, persistent OAuth uses Android Keystore when the native keyring binding cannot load. Install the matching Termux:API app unless your build already includes the API. Run `pkg install termux-api`, then check access with `termux-keystore list`. No global or per-server configuration changes are needed. See [Android/Termux OAuth setup and storage](../OAUTH.md#android--termux).

Unauthenticated, header-token and stdio servers work without Keystore. Public HTTP servers defer credential-store access until an OAuth challenge.

### Lifecycle Modes

- **`lazy`** (default) — Connect on selected discovery or first call, then disconnect after idle timeout. Cached metadata keeps search/list working without connections. Configured pins can intentionally discover their server at startup.
- **`eager`** — Connect at startup but don't auto-reconnect if the connection drops. No idle timeout by default (set `idleTimeout` explicitly to enable).
- **`keep-alive`** — Connect at startup. Auto-reconnect via health checks with bounded exponential backoff (30s → 60s → 120s → 240s → 300s max, reset on connect). Servers waiting for OAuth authentication are skipped until authenticated. No idle timeout. Use for servers you always need available.
- **`lazy-keep-alive`** — Connect on selected discovery or first call (like `lazy`); configured pins can discover it at startup. Once spawned, never idle-shut down and auto-reconnect via health checks with bounded exponential backoff if the process dies (like `keep-alive`). Use for servers that are expensive to start but should stay resident after their first use.

### Settings

```json
{
  "settings": {
    "toolPrefix": "mcp",
    "idleTimeout": 10,
    "requestTimeoutMs": 30000,
    "showStatusIcon": true,
    "mcpFooterStatus": "compact",
    "hostConfigDiscovery": "off",
    "approveTools": ["github_delete_*", "notion_update_*"],
    "trace": {
      "enabled": true,
      "file": ".pi/fitch-mcp-adapter/traces/mcp.jsonl",
      "maxBytes": 262144,
      "maxEvents": 10000
    }
  },
  "mcpServers": {}
}
```

| Setting                                       | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolPrefix`                                  | `"mcp"` (default: `mcp__<server>__<tool>`), `"server"` (`<server>_<tool>`), `"short"` (strips `-mcp` suffix), or `"none"`. Every formatted name is sanitized to `[A-Za-z0-9_-]`, capped at 64 characters with a deterministic hash suffix on truncation, and disambiguated with a hash suffix on collisions. Per-server `toolPrefix` overrides this for that server.                                                                                                                                            |
| `idleTimeout`                                 | Global idle timeout in minutes (default: 10, 0 to disable)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `requestTimeoutMs`                            | Global per-request wire inactivity timeout in milliseconds for live MCP calls (if omitted or `<= 0`, the MCP SDK 60s default is used; reset on `notifications/progress`; does not cap pre-dispatch recovery, auto-auth, or modern `input_required` dialogs)                                                                                                                                                                                                                                                     |
| `showStatusIcon`                              | Show the plug icon in MCP status and connection text (default: `true`). Set to `false` for plain `MCP: ...` text.                                                                                                                                                                                                                                                                                                                                                                                               |
| `mcpFooterStatus`                             | MCP footer verbosity: `"compact"` (default) for `MCP connected/enabled`, `"full"` for enabled/connected/disabled detail, or `"off"` to clear the persistent footer status. `/mcp status` remains available.                                                                                                                                                                                                                                                                                                     |
| `hostConfigDiscovery`                         | Host-specific config policy: `"off"` (default) or `"on"` (explicitly load detected host configs as the lowest-precedence fallback)                                                                                                                                                                                                                                                                                                                                                                              |
| `approveTools`                                | `true` to require approval before every MCP tool call or resource read, an array of glob patterns such as `["github_delete_*", "notion_update_*"]`, or `false` to disable approval. Resource listings are not approval-gated. Per-server `approveTools` overrides this.                                                                                                                                                                                                                                         |
| `uiViewer`                                    | Default viewer for MCP App UI: `"auto"` (default: Glimpse on macOS when installed, otherwise browser in interactive sessions; skipped like `"none"` in headless/non-UI sessions such as subagents and `pi -p`), `"browser"`, `"glimpse"`, or `"none"` (disable MCP App UI completely — no UI fetch, local server, window, TUI notification, or result footer). Per-server `uiViewer` overrides this; `MCP_UI_VIEWER` overrides both. Explicit `"browser"` or `"glimpse"` still opens a viewer in headless runs. |
| `uiToolConsent`                               | Default consent policy for MCP App UI tool calls: `"once-per-server"` (default: prompt once per server in the UI), `"always"` (allow UI tool calls without the UI consent prompt), or `"never"` (reject UI tool calls with HTTP 403). Per-server `uiToolConsent` overrides this. `approveTools` still applies independently.                                                                                                                                                                                    |
| `mcpServers.<name>.oauth.authorizationParams` | Extra authorization URL parameters for provider-specific OAuth extensions. Flow-owned parameters such as `client_id`, `redirect_uri`, `scope`, `state`, `code_challenge`, `response_type`, and `resource` cannot be overridden.                                                                                                                                                                                                                                                                                 |
| `directTools`                                 | Global default for all servers (default: false). Per-server overrides this.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `freezeDirectTools`                           | Keep pinned/active direct tools and the `<mcp_servers>` prompt snapshot frozen after initial sync so automatic reconnects and list-change notifications do not rebuild the system prompt, while still allowing non-active deferred catalog tools to refresh. Use `mcp({ action: "connect", server: "server" })` or `/mcp reconnect <server>` to rediscover deliberately. Default: false.                                                                                                                        |
| `disableProxyTool`                            | Hide `mcp` once configured pinned tools are available. Legacy resource pins keep it available for resource access.                                                                                                                                                                                                                                                                                                                                                                                              |
| `autoAuth`                                    | Auto-run OAuth on `connect`/tool calls when a server needs auth, then retry once (default: false).                                                                                                                                                                                                                                                                                                                                                                                                              |
| `sampling`                                    | Allow MCP servers to sample through Pi models (default: true when UI approval is available). Pi matches `modelPreferences.hints` in order against available models. `costPriority`, `speedPriority`, and `intelligencePriority` rank each matching group and the remaining pool of current and available models. Without preferences, Pi tries the current model first, then available models with configured authentication.                                                                                   |
| `samplingAutoApprove`                         | Skip sampling confirmation prompts. Required for sampling in non-UI sessions (default: false).                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `elicitation`                                 | Allow MCP servers to request user input through Pi dialogs (default: true when Pi UI is available).                                                                                                                                                                                                                                                                                                                                                                                                             |
| `exposeSkills`                                | Auto-discover and register verified SEP-2640 MCP skills from connected servers into Pi `resources_discover` (default: `true`). Set this to `false` to disable skill discovery for every server. With discovery enabled, a server can opt out with `exposeSkills: false`. Untrusted project servers are never exposed.                                                                                                                                                                                           |
| `outputGuard`                                 | Guard oversized MCP output: `true` (default), `false`, or `{ maxBytes, maxLines, detailsMaxBytes }`. See [Output Guard](#output-guard).                                                                                                                                                                                                                                                                                                                                                                         |
| `trace`                                       | Opt-in metadata-only protocol tracing. Set `{ enabled: true }` globally or `trace: true` on a server. The per-session JSONL file defaults to `.pi/fitch-mcp-adapter/traces/`; `file`, `maxBytes` (default 262144), and `maxEvents` (default 10000) can be set. Raw MCP payloads, prompts, tool arguments/results, auth data, and URLs are never persisted.                                                                                                                                                      |
| `authRequiredMessage`                         | Custom message returned in tool results when a server needs or fails OAuth authentication. `${server}` is replaced with the server name; when unset, the adapter provides default recovery guidance (`auth-start` and `/mcp-auth` for standard OAuth, or cross-app IdP/source setup guidance).                                                                                                                                                                                                                  |

Per-server `idleTimeout`, `requestTimeoutMs`, `approveTools`, `uiViewer`, and `uiToolConsent` override the global settings. `debug` remains stderr display and is unrelated to protocol tracing.

### Tool Approval

Use `approveTools` when a tool should stay visible but not run without confirmation. This is useful for destructive or high-cost actions where hiding the tool would make planning harder, but running it silently is too risky.

```json
{
  "settings": {
    "approveTools": ["github_delete_*", "notion_update_*"]
  },
  "mcpServers": {
    "github": { "approveTools": ["delete_*", "merge_pull_request"] },
    "docs": { "approveTools": false }
  }
}
```

When a tool call (from the proxy tool, a direct MCP tool, or an MCP UI iframe) or resource read matches `approveTools`, Pi asks: **Allow once**, **Allow for session**, or **Deny**. Resource listings are not approval-gated. Concurrent confirmation prompts for the same server and tool serialize cleanly so choosing **Allow for session** satisfies waiting callers without duplicate dialogs. The dialog dismisses itself when its tool call or the session is cancelled. Session approvals are kept in memory only. Denied calls and blocked headless calls (`approval_denied` / `approval_required`) fail closed and return `isError: true`. `excludeTools` still removes tools entirely.

### Output Guard

Oversized MCP tool/resource results are guarded by default so a single huge response can't blow up the model context window or the session file:

- Inline text output is capped at **50 KiB / 2,000 lines** (matching Pi's built-in `bash` guard). Larger MCP tool/resource outputs truncate to a head preview and reuse the single canonical `resultRef` artifact (`mcp-result-*.txt`) in one truncation notice pointing to `mcp({ action: "read-result", ref, ... })` (without writing a second `output-*.txt` file or setting `outputGuard.fullOutputPath`). Plain guarded outputs without a retained MCP envelope still save full text to `output-*.txt` (`outputGuard.fullOutputPath`) for `read`/`grep` or `read-result` paging.
- **Image content blocks pass through unchanged** — only text output is guarded. Images are delivered to the provider as native image content.
- In gateway and direct modes, `details.mcpResult` is kept raw when its JSON is **≤ 16 KiB**; larger results use a compact summary and retain the full raw JSON in a file.
- Structured data, media, resources, extra protocol fields, and oversized results retain a saved raw result in `details.resultRef` (and `mcpAdapter.resultRef` for structured gateway calls). When output is truncated, the truncation notice carries that `resultRef` directly; an additional inline `[MCP result saved: ...]` footer is appended only for untruncated results that carry extra unrendered top-level envelope fields (or a save error). Tiny plain-text results remain inline without an artifact. Model-facing display text appends pretty-printed `structuredContent` JSON whenever `structuredContent` is present and no text block in `content` already serializes an equal JSON value (avoiding duplication for spec backwards-compatible servers while surfacing summary-plus-data results inline, bounded by the 50 KiB / 2,000-line output guard); `structuredContent` also remains intact in codemode `CallToolResult` payloads and retained `resultRef` artifacts.

Tune the limits with the object form:

```json
{
  "settings": {
    "outputGuard": { "maxBytes": 51200, "maxLines": 2000, "detailsMaxBytes": 16384 }
  }
}
```

Set `"outputGuard": false` — or the env kill switch `MCP_OUTPUT_GUARD=0` — to disable the guard and restore raw output behavior. Recovery notices remain visible even when a configured cap is too small to fit them. Saved files are created under the system temp directory (or the SDK host's `outputDirectory`) with mode `0600` on POSIX. On Windows, spill privacy depends on the destination directory's ACL. Returned result, payload and UI-history paths belong to the reader or embedding host, which owns their retention and deletion. Closing a UI session, reloading the adapter or shutting down Pi does not delete them: existing chat history can still refer to those files. Delete only files whose references you no longer need. The OS may remove files in its temp directory; use a persistent `outputDirectory` when references must survive that cleanup. Spilled MCP output and UI history may contain sensitive data.

Read a retained result without repeating the MCP operation:

```js
mcp({
  action: "read-result",
  ref: "/returned/result/path",
  path: "/structuredContent/rows",
  fields: ["id", "title"],
  offset: 0,
  limit: 12000,
});
```

`path` is an RFC 6901 JSON Pointer. Resolution checks the saved MCP envelope root first (such as `/structuredContent/rows` or `/content/0/text`), automatically decoding UTF-8 text-typed resource blobs when addressed via `/contents/<i>/blob`, `/contents/<i>/text`, `/content/<i>/resource/blob`, or `/content/<i>/resource/text`. When a pointer misses the outer envelope, `read-result` also resolves it directly inside parseable JSON text blocks (`content[*].text` or `contents[*].text`/UTF-8 text blobs) so pointers like `/rows` or envelope-colliding nested paths like `/content/title` work without wrapping them in envelope paths. When a pointer still misses, the error names the nearest valid parent path, its available keys or array bounds, and the top-level keys of any embedded JSON payload.

| Saved file                                | Pointer roots                                                                                             |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| MCP tool result (`resultRef`)             | `/structuredContent`, `/content/0/text`, or directly into JSON encoded inside a text block (e.g. `/rows`) |
| Resource result (`resultRef`)             | `/contents` for the resource list, or directly into JSON encoded inside a text resource (e.g. `/items`)   |
| Rendered output (`outputPath`)            | Omit `path` and `fields` to page the saved text. There is no MCP envelope.                                |
| UI history (`resultRef` or `historyRefs`) | Omit `path` and `fields` to page grouped text or the original JSONL events. There is no MCP envelope.     |

When `path` selects a string (such as `/content/0/text`), `read-result` returns the raw unescaped string directly rather than JSON-encoding it again. Non-string JSON selections are serialized as compact JSON. Oversized MCP calls retain a single canonical `resultRef` artifact and emit one truncation notice instead of duplicating plain text into a second file.

`fields` keeps immediate keys on the selected object or each object in an array. With no `path`, it unwraps `structuredContent` or a single JSON-in-text payload, unless a requested key exists only on the outer MCP envelope. For example, `fields: ["content"]` selects the raw content blocks if the payload has no `content` key. A `path` that selects a JSON-encoded text block projects from the parsed block. Selection happens before paging. `offset` and `limit` count characters in the selected text or compact JSON, starting at zero. Readback defaults to 12,000 characters and stays within the output guard's byte and line limits. Continue with `details.nextOffset` until it is `null`. A failed read, including a missing pointer, returns a tool error. Readback requires an existing adapter artifact in this host's output directory and never calls the server again.

Retained results, rendered output, and UI history use unique files in a shared private directory per output root. The adapter leaves those files in place for readback after a reload. On first use of the system temporary directory, it removes empty `pi-mcp-output-*` directories older than one hour. Custom output roots are not swept.

### Multi-call work

Use Pi's `codemode` tool for loops, filters, and dependent tool calls. Start with `await api("mcp_<server>")` for a server's tool signatures or `await api({ query, namespace: "mcp_<server>" })` for a focused lookup. Scripts can also use `searchTools(query, { namespace? })`, `describeTool(name)`, and `describeNamespace(name)`; the namespace accepts either `mcp_<server>` or the raw `<server>` alias. Call a registered tool as `await tools.<flat_name>(args)` or use gateway actions such as `tools.mcp({ action: "read-result", ... })`. Each nested call runs through Pi's tool pipeline and the adapter's normal execution path, so authentication, approvals, filters, `beforeExecute`, `onToolCall`, output guards, and cancellation apply to it.

Tools whose schema contains provider-incompatible parameter names (such as `$vectorSearch` or `StartTime<`) use `codemode` exposure even if configured as direct or deferred. They are callable from codemode scripts or `mcp({ action: "call", ... })`, but `tool_search` cannot declare them to the model. Hidden tools stay hidden. `/mcp status` reports affected servers. The adapter activates `codemode` for codemode-only tools when available; you can also enable it explicitly with `+codemode` in `defaultTools` or `--tools`.

Pi's `<codemode>` prompt section lists namespaces with registered deferred or codemode tools, using a one-line summary from the configured server description or server instructions. `<mcp_servers>` lists the remaining enabled servers, including lazy servers without a cached catalog. Without a `<codemode>` section, `<mcp_servers>` lists all enabled servers.

Every registered catalog MCP tool matches Pi's built-in MCP codemode contract: `await tools.<flat_name>(args)` resolves to the untruncated `CallToolResult` (`{ content, structuredContent?, isError? }` with `_meta` stripped), even when the response exceeds the 16 KiB `detailsMaxBytes` or 50 KiB display-output limits. Session `details` and model-facing `content` remain bounded. MCP tool errors (`isError: true`) still resolve to their `CallToolResult`; non-provider failures (such as approval denial, missing auth, disabled servers, or transport errors) reject with an `Error`. Image blocks in `result.content` pass directly to codemode's `image(block)`.

Default gateway calls (`tools.mcp({ action: "call", ... })` without `format`) return display text capped at 50 KiB by default. Use the gateway with `format: "structured"` **on the original call** when calling through the gateway and your script needs the provider payload and adapter receipt (`resultRef`):

```js
const result = await tools.mcp({
  action: "call",
  server: "docs",
  tool: "list_rows",
  args: {},
  format: "structured",
});
```

When the provider returned a result, `result.mcpResult` holds its full untruncated blocks and any `structuredContent` without protocol `_meta` fields (bypassing the 16 KiB `details.mcpResult` summary limit) and `result.mcpAdapter.omitted` is `false`. When present, `result.mcpAdapter.resultRef` names the complete saved protocol envelope. `result.mcpAdapter.outputPath` names saved rendered text instead. The format option does not change what Pi displays or what the adapter saves.

If the adapter returns a diagnostic instead of a provider result, `mcpAdapter.omitted` is `true` and `mcpAdapter.error` gives the code, such as `approval_required`. Read `mcpAdapter.message` for the explanation when present. The receipt includes `isError: true` only when Pi marks the call as a tool error. Argument validation and other failures that reject in Pi before the adapter returns a result still reject in codemode.

`server_backoff` is an error: the adapter did not dispatch the call because the server recently failed to connect. Automatic lazy retries back off exponentially (2s → 10s → 30s → 60s max, resetting on a successful connect). Both `server_backoff` and `mcp({ action: "status" })` include the sanitized last failure reason (retained until the server connects or resets); `server_backoff` also reports remaining backoff seconds and notes that `mcp({ action: "connect", server })` bypasses backoff immediately. Live stdio connections retain a bounded recent `stderr` tail so mid-session crashes include the process output alongside transport errors. `ambiguous_outcome` means a dispatched call may have run; read back its outcome before repeating it.

The adapter shows `Expected parameters:` when an error points to the tool's input arguments. It leaves that hint out of upstream query, API, authentication, and transport failures.

Set `format: "structured"` on `read-result` to get `{ text, ref, path?, offset, nextOffset, totalCharacters }` without a continuation notice in `text`. Pass `readAll: true` with `format: "structured"` (and without `offset` or `limit`) to return the entire selected value in one call (`offset: 0`, `nextOffset: null`) while keeping model-facing display text within the normal output limits. Without `format: "structured"`, the script gets display text as before. Failed reads reject in either format. If the call returned a `resultRef`, read it in one call or join pages before decoding a JSON selection:

```js
const ref = result.mcpAdapter.resultRef;
const path = "/content/0/text";
let offset = 0;
let originalText = "";
do {
  const page = await tools.mcp({ action: "read-result", ref, path, offset, format: "structured" });
  originalText += page.text;
  offset = page.nextOffset;
} while (offset !== null);
// originalText is already the raw unescaped string from the text block.
// Decode with JSON.parse(originalText) only if this server's text payload is JSON.
```

### MCP Resources

Resources are catalog entries addressed by URI, separate from tools:

```js
mcp({ action: "resources", server: "docs", limit: 12, offset: 0 });
mcp({ action: "read-resource", server: "docs", uri: "docs://guide" });
mcp({ action: "read-resource", server: "linear", uri: "linear://issue/ENG-123" });
```

`resources` returns both static resources (`items`, preserving native descriptor fields such as name, title, MIME type, icons, and `_meta`) and URI templates (`resourceTemplates`, fetched from `resources/templates/list` when advertised). Connected servers reflect their live resources and templates rather than stale cached lists. MCP App UI bundles (`ui://` URIs) are excluded from model-facing resource listings while remaining available to MCP App sessions.

`read-resource` accepts any valid URI on an enabled server — static resources, templated URIs instantiated from `resourceTemplates`, or URIs returned in `resource_link` blocks — without requiring the URI to pre-exist in the static catalog. `exposeResources`, disabled servers, authentication, session recovery, approval policy (`approveTools`), `beforeExecute`, `onToolCall`, and output/media rendering remain binding. `includeTools` and `excludeTools` filter tools only and never hide or block resources.

### MCP Prompts

MCP servers can advertise prompt templates alongside tools and resources. Both users (via slash commands) and agents (via the `mcp` gateway) can discover and render them:

```js
mcp({ action: "prompts" });
mcp({ action: "prompts", server: "agent-board" });
mcp({
  action: "get-prompt",
  server: "agent-board",
  prompt: "create_plan",
  args: { topic: "retry policy" },
});
```

`prompts` lists prompt names, descriptions, and arguments (with `required` flags) across known servers, or connects on demand when `server` is specified. `get-prompt` fetches and renders a prompt through `prompts/get` with automatic OAuth and expired-session recovery, returning native Pi content blocks (text, vision-safe `ImageContent`, embedded resource text/blobs, and `resource_link` metadata) bounded by the output guard.

The adapter also registers cached prompt definitions as Pi slash commands under `/mcp__<server>__<prompt>` (never double-prefixing when `toolPrefix: "mcp"`), refreshes their metadata whenever a server connects, and wires MCP `completion/complete` into slash-command argument autocomplete when a connected server advertises `capabilities.completions`. Arguments support positional and `key=value` forms with quoting; required arguments are validated before `prompts/get` is called.

```text
/mcp__agent_board__create_plan "harden retry policy"
/mcp__agent_board__review_pipeline status=paused
/mcp prompts
```

Prompt messages preserve `[user]` and `[assistant]` role markers for multi-message results and forward vision-safe embedded images as native Pi `ImageContent` instead of collapsing them to placeholders. Servers without the `prompts` capability are not probed.

### MCP Skills

Verified SEP-2640 MCP skills are automatically exposed into Pi's `resources_discover` (`skillPaths`) by default (`exposeSkills: true`).

- **Trust and origin gates:** Skills from project-local configs are never exposed unless Pi has marked the project trusted (`ctx.isProjectTrusted()`). Servers that do not advertise the skills capability are skipped without probing.
- **Verification and isolation:** Each skill's `SKILL.md` and listed bundle resources are verified through `@modelcontextprotocol/client/ext/skills` before being materialized into a private per-runtime directory under `<Pi agent dir>/mcp-skills/` (`0700` directories and `0600` files on POSIX; on Windows, privacy depends on the destination ACL) and validated with Pi's skill loader. Unverified, dynamic, or traversal-risk skills are rejected individually without breaking valid sibling skills or the server connection.
- **Lifecycle, refresh, and cleanup:** Connected servers can run tools while skill verification continues. At startup, Pi can load verified skills from `eager` and `keep-alive` servers. `lazy` and `lazy-keep-alive` servers stay disconnected and omit skills on fresh sessions (`startup`, `new`, `resume`) even when skills were previously cached. If skills finish verifying after Pi loads its resources, the adapter prompts you to run `/reload`. A reload can restore already verified skills in the same session if the server configuration and trust still allow them. Eager and keep-alive servers reconnect and verify their current skills again; lazy servers stay disconnected until needed. An unchanged server keeps its verified skill files while reconnecting. The adapter removes the files when it closes a server without reconnecting, disables skill exposure, or ends the session.

### MCP Elicitation

When Pi exposes dialog-capable UI, the adapter advertises form elicitation support. Forms use Pi's stock `select()` and `input()` dialogs, validate the response, go straight to `input()` for single-action primitive fields (without a redundant `"Enter value"` choice prompt), and provide a review/edit step before submission. Explicit refusal maps to MCP `decline`; dismissing a dialog maps to `cancel`, and a dialog that is still open when the Pi session stops is dismissed automatically.

URL mode is advertised in both TUI and RPC UI hosts. The adapter displays the requesting server, target host, and full URL, always requires consent before opening the browser, and launches URLs through Pi's host browser opener (`BROWSER` / `openBrowser` when provided). It also handles URL-required tool errors (`-32042`) and completion notifications; after completing the browser interaction, retry the original tool call.

### Typed Discovery and Pinned Tools

Every eligible cached or live tool registers as a Pi tool under its flat prefixed name, with `mcp_<server>` namespace metadata, the raw `<server>` name as an alias, optional configured server `description`, and the server's instructions. Cached tool schemas older than 7 days remain discoverable if the server configuration is unchanged. For example, two workspaces running `node ./server.mjs` under the same server name have different cache identities because their working directories differ. Changing the configured `protocolVersion` also invalidates the entry. Age-expired schemas do not activate startup pins. The next connection refreshes `mcp-cache.json` without evicting another workspace's differently named server merely because its schema is old. If the configuration changes, the adapter ignores the old server metadata.

User-global stdio servers without an explicit `cwd` or relative launch paths share cached metadata across working directories. Matching metadata from 8.0.75 or earlier can still seed deferred discovery for user-global servers. The old cache did not record the default stdio working directory or configured protocol, so it cannot activate startup pins or skip protocol negotiation. A fresh legacy entry with configured pins triggers discovery at startup. An age-expired entry stays deferred until the server connects. Project definitions do not use the legacy fallback.

Pinned tools (`directTools`) are direct tools, active from startup. A pin that the branch recorded removing stays off after resume and tree navigation, as Pi keeps any recorded removal; a `tools` allowlist or `+name` selection that names the pin still activates it. Other catalog tools default to `deferred` exposure. Pi does not declare them to the model until `tool_search` loads them. `codemode` scripts and nested tool execution can call them at any time. Loading does not execute a tool.

Pi's transcript records which loaded tools a branch declares and restores them across resume, reload, and branch navigation in default-tool sessions; SDK sessions that pass a plain `tools` allowlist or `noTools` own their initial selection, and tree navigation restores the branch loadout in every session. Host tool allowlists remain binding. Loaded schemas remain available rather than unloading each turn; activation changes declarations and can invalidate the prompt-cache prefix.

Tools that a server drops from its catalog, tools of disabled servers, and tools outside the current working directory's configuration are re-registered with `hidden` exposure, which withdraws them from every path until the catalog offers them again. A returning pin is active again only if it was active when it left. If the session resumes or moves to another tree branch while the pin is withdrawn, that branch decides instead: the pin returns active unless the branch recorded removing it. Legacy resource pins keep the gateway registered even with `disableProxyTool: true`.

Both official Pi and the maintained fork use public tool registration and active-tool APIs. Always use the exact name returned by discovery rather than constructing names.

Tool execution uses Pi's public request-boundary scheduling, not retired native async or pending-call APIs. Configured approval, MCP App UI consent, and the `beforeExecute` sequential checkpoint barrier remain binding.

Add `directTools` to pin frequently used tools into the initial active set:

Per-server (the `mcp.example.com` URLs are placeholders for your own endpoints):

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp"],
      "directTools": true
    },
    "github": {
      "url": "https://mcp.example.com/github",
      "directTools": ["search_repositories", "get_file_contents"]
    },
    "huge-server": {
      "url": "https://mcp.example.com/catalog"
    }
  }
}
```

| Value                  | Behavior                                                         |
| ---------------------- | ---------------------------------------------------------------- |
| `true`                 | Pin all eligible real tools from this server                     |
| `["tool_a", "tool_b"]` | Pin these tools (use original MCP names)                         |
| Omitted or `false`     | No initial pins; `tool_search` loads tools when needed (default) |

To set a global default for all servers:

```json
{
  "settings": {
    "directTools": true
  },
  "mcpServers": {
    "huge-server": {
      "directTools": false
    }
  }
}
```

Per-server `directTools` overrides the global setting. The example above pins tools for every server except `huge-server`, whose tools remain discoverable.

Set `MCP_DIRECT_TOOLS=__none__` before loading the adapter to suppress all typed-tool registration, including pins and deferred catalog tools. Gateway search can still discover schemas; use gateway calls instead. Normal tool filters, host allowlists, and disabled-server settings still apply.

To expose only a subset of a server's tools, add `includeTools`. Values can be exact original names, prefixed names, or simple glob patterns (`includeTools` and `excludeTools` filter tools only; use `exposeResources: false` to disable resources):

```json
{
  "mcpServers": {
    "dokploy": {
      "url": "http://localhost:3845/mcp",
      "directTools": true,
      "includeTools": ["get_*", "dokploy_list_apps"]
    }
  }
}
```

To hide specific tools while still using `directTools: true`, add `excludeTools` on the server. `excludeTools` is applied after `includeTools`:

```json
{
  "mcpServers": {
    "figma": {
      "url": "http://localhost:3845/mcp",
      "directTools": true,
      "excludeTools": ["get_metadata", "figma_get_code_connect_map"]
    }
  }
}
```

`includeTools` and `excludeTools` filter typed tools, gateway tool discovery, and the `/mcp` panel; resources are gated separately by `exposeResources`. App-only tools stay out of the model catalog and pin choices.

Active schemas consume context; inactive cached schemas do not. Pin the tools you routinely need and discover the rest as the task requires.

The adapter discovers missing metadata for configured `directTools` pins at startup, in parallel with eager and keep-alive connections. Age-expired metadata for an unchanged lazy server does not trigger startup discovery. An empty cache does not trigger discovery of every lazy server. Search coverage and `call`/`describe` misses report which configured servers are still unknown.

When Fitch Pi restores a working session with selected MCP tools missing from the cache, the adapter reconnects their servers before the first prompt runs. It uses ownership recorded on the session branch or, for older sessions, a unique match among enabled server prefixes. Connection settings can change without losing the recorded ownership. Unrelated servers stay lazy.

### Live tool discovery

`tool_search`, `codemode`, and the gateway's `list`, `search`, `describe`, and `instructions` actions recheck stale tool lists on existing connections. Overlapping requests share one `tools/list` per server. A timeout after two seconds or a transient error leaves the last known tools available. Discovery does not start an interactive OAuth flow.

The [MCP caching hints](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching) apply independently of the seven-day startup cache. `ttlMs` is capped at 24 hours. Zero means the next discovery checks again immediately. Without a hint, the adapter checks after five minutes, or 15 minutes while subscribed to tool changes. A `list_changed` notification or dropped subscription invalidates the list. Reopening the subscription also checks for missed changes. A changed string `catalogVersion` or `*/catalogVersion` in `tools/list` or `tools/call` result `_meta` triggers a background check.

Before a turn and during discovery, a running session can pick up newer `mcp-cache.json` entries for disconnected servers without connecting. It retries entries skipped while a server was connected or credential storage was unavailable. At startup, after configuration changes, and during discovery, the server configuration must match. A session closing with older tools does not replace a newer list from another session.

The cache stores a hash of the authentication context, never authentication credentials. OAuth-capable servers record a hash even for anonymous discovery. Older entries without that marker require rediscovery. When the authentication context changes, only a tool list explicitly marked `cacheScope: "public"` can be reused. That scope does not extend to prompts, resources, instructions, or other server metadata.

When a cached tool is missing or its arguments fail local schema validation, the adapter rechecks the targeted server once before returning the error. This happens before dispatch and does not replay calls. To reconnect deliberately, use `mcp({ action: "connect", server: "name" })` or `/mcp reconnect <server>`.

`settings.freezeDirectTools: true` keeps pinned and active tools, existing one-line `<codemode>` namespace descriptions, and `<mcp_servers>` stable after initial sync. Inactive deferred and codemode tools still receive new definitions and full namespace instructions. If the adapter did not have a verified catalog for a server when the tools froze, the first verified catalog can activate its configured pins.

Run `/mcp` to see known tools, per-tool and per-server token estimates, pinned counts, resource counts, config validation notices, and connection state (including `disabled`, `failed`, and `needs auth`; untrusted project servers are blocked and reported by `/mcp status` instead of opening the panel). Uncached servers say **undiscovered**. Expand a server to pin or unpin real tools; resources have no checkboxes and use the resource actions instead. Pin changes apply to the current session and persist through `directTools`. Discovered session selections are separate from these startup pins: unpinning leaves a tool active if discovery already selected it for the current branch. Press Enter on a server that needs auth or `ctrl+a` on an OAuth server to authenticate; `ctrl+r` reconnects. Pressing `Space` on disabled servers is ignored cleanly, and the 60-second inactivity auto-close timer pauses while edits are unsaved or an auth/reconnect operation is running. Broader setup changes can use `/mcp reload` or `/reload`.

**Guided first-run setup:** Run `/mcp setup` to inspect detected shared MCP files, adopt compatibility imports from other hosts, open discovered config paths, preview exact before/after file diffs for writes, scaffold a minimal project `.mcp.json`, add a curated known server (DeepWiki, Context7, Notion, GitHub, or Chrome DevTools), or quick-add RepoPrompt into a standard/shared MCP file.

In Pi's fullscreen terminal mode, use the mouse wheel to move the selection in `/mcp`, `/mcp-auth`, and `/mcp setup`, or click a row to select it. Use the keyboard to run the selected action.

Scaffolding creates a new file only. If `.mcp.json` already exists when the write runs, setup reports the error and leaves its contents unchanged.

### MCP UI Integration

MCP servers can ship interactive UIs via [MCP Apps](https://github.com/modelcontextprotocol/ext-apps). The adapter uses MCP Apps 2.2.0. When you call a tool that has a UI resource, the adapter opens it in a native macOS window via [Glimpse](https://github.com/hazat/glimpse) if available, otherwise falls back to the browser.

**How it works:**

1. Agent calls a tool like `launch_dashboard`
2. The tool's metadata includes `_meta.ui.resourceUri` pointing to a UI resource
3. The adapter fetches the UI HTML and opens it in an iframe
4. The UI can call MCP tools and send messages back to the agent

**Native rendering and viewer selection:** On macOS, if [Glimpse](https://github.com/hazat/glimpse) is installed (`pi install npm:glimpseui`), UIs open in a native WKWebView window instead of a browser tab. Configure `uiViewer` globally in `settings.uiViewer` or per server in `mcpServers.<name>.uiViewer` (`"auto"`, `"browser"`, `"glimpse"`, or `"none"`), or override both with the `MCP_UI_VIEWER` environment variable (`browser`, `glimpse`, `auto`, or `none` / `off` / `disabled`). In headless or non-UI sessions (such as subagents and `pi -p`), `"auto"` and unset defaults behave like `"none"` so tools run autonomously without popping open desktop windows; setting `"browser"` or `"glimpse"` explicitly still opens a viewer when needed. With `"none"`, MCP App UI is skipped completely — no UI resource is fetched, no local UI server or window starts, other active UI sessions stay untouched, no TUI notification appears, and the tool returns its inline result and structured data cleanly without any UI suffix.

**App chat and background activity:** MCP Apps `ui/message` text and legacy prompts are passed to Pi as app-originated chat requests. A chat request can start a turn when Pi is idle or queue during a run. It is not a message from the user: the protocol's `role: "user"` carries no proof of a user gesture. Apps can send a named chat request as `intent\n{json}` in a text block. Legacy intents, including receipts for app tool calls and links, stay in UI history and never start an agent turn. They describe app activity, not user approval. `ui/update-model-context` does not start a turn either. Only the latest pending update is attached to the next user prompt or app chat request; if the user closes the UI before typing their next prompt, the unconsumed context is retained until that prompt arrives (and cleared once consumed, replaced by an empty update, or superseded by a newer UI session). `ui/open-link` allows only `http:`, `https:`, and `mailto:` URLs on both the local proxy and the browser host page.

**Session reuse:** When the agent calls the same tool again while its UI is already open, the adapter pushes the new result to the existing window instead of replacing it. This enables live updates — the agent can refine a chart, add data, or respond to user input without losing the current view. Different tools still replace the session as before.

**Message types from UI:**

| Legacy type | Purpose                                   |
| ----------- | ----------------------------------------- |
| `prompt`    | App chat request that can trigger a turn  |
| `intent`    | Named app activity recorded in UI history |
| `notify`    | Fire-and-forget notification              |
| `message`   | Generic message payload                   |
| (custom)    | Any other type forwarded as legacy intent |

**Retrieving UI messages:**

```
mcp({ action: "ui-messages" })
```

Returns completed UI sessions (the last ten) plus a non-destructive snapshot of the active open UI session when it has pending messages, grouped in the existing prompt → intent → context → notification order. Prompt handoffs are also normalized into intents. Prompts, intents and notifications are saved in private disk history as they arrive; context updates and SSE replay retain their existing bounds. Small retrievals keep the original inline content/details. Large retrievals return `resultRef` for the complete grouped output and `historyRefs` for original JSONL events; use `read-result` with `offset`/`limit` to page them without rerunning UI actions. Plain output pages are streamed without loading the entire artifact into memory. Snapshotting an active open session keeps it open and leaves its messages intact until it completes (`details.cleared` is `false` and `details.activeSession` is `true`).

Retrievals run one at a time per adapter state, so concurrent callers cannot consume the same sessions twice. Each retrieval snapshots pending sessions after the preceding retrieval finishes. Retrieval drains only the sessions included in a usable inline/file receipt; read/write failure leaves them available for retry. History-write failure is explicitly reported, and unsaved events remain recoverable in the current instance's memory. **If normal storage fails and you then reload or exit, that unsaved tail is lost.** There is deliberately no session-journal rescue or alternate recovery file. Retrieve the pending messages before reloading or exiting when possible; do not treat the warning as a durable receipt. This rare failed-storage boundary does not change normal disk-history persistence or failed-delivery recovery. Files use private directory/file permissions and the existing output-directory lifetime: receipts remain readable after draining or UI closure, and are not deleted automatically. Remove artifacts only when you no longer need recovery. New sessions completed during retrieval are not cleared.

Messages and context updates are accepted only while the UI is open. An upload finishing after completion is rejected before it can invoke callbacks or alter history. Retrieval verifies the accepted history prefix's byte and event counts; truncated history remains pending recovery instead of being delivered and cleared.

**Host browser controls (when the host window has focus):**

- **Cmd/Ctrl+Enter**: Complete and close
- **Escape**: Cancel and close; while the tool consent dialog is open, Escape dismisses the dialog as a denial and leaves the UI open
- **Done / Close UI buttons**: Complete and close, or cancel and close

The host page handles these keyboard shortcuts while the host window, not the embedded app iframe, has focus; Cmd/Ctrl+Enter is inactive while the tool consent dialog is open.

**Technical notes:**

- Tool consent (`uiToolConsent`) gates whether UIs can call MCP tools: `"once-per-server"` (default), `"always"` (auto-allow UI tool calls without showing the UI consent prompt), or `"never"` (reject UI tool calls with HTTP 403). Set globally in `settings.uiToolConsent` or per server in `mcpServers.<name>.uiToolConsent`. `approveTools` remains enforced independently.
- `_meta.ui.visibility` controls audience: tools marked app-only stay out of the model tool list, and tools marked model-only cannot be called from the UI iframe.
- Works with both stdio and HTTP MCP servers
- Uses a local MCP Apps AppBridge bundle for browser↔server communication
- Enforces CSP from standard `_meta.ui.csp` and OpenAI-compatible `_meta["openai/widgetCSP"]` metadata in the response header while preserving provider HTML.

### Local Example: Interactive Visualizer

A minimal MCP UI example at `examples/interactive-visualizer` demonstrating charts, bidirectional messaging, and streaming. From that directory:

```bash
npm install
npm run build
npm run install-local
```

Restart pi, then ask the agent to show a chart — it calls `show_chart` and opens the UI in Glimpse (macOS) or the browser. Use `npm run uninstall-local` to remove the MCP entry.

### Import Existing Configs

Shared MCP files are loaded automatically. Use `imports` only for host-specific config formats that are not already covered by `.mcp.json` or `~/.config/mcp/mcp.json`.

```json
{
  "imports": ["cursor", "claude-code", "claude-desktop", "opencode"],
  "mcpServers": {}
}
```

Supported compatibility imports: `cursor`, `claude-code`, `claude-desktop`, `opencode`, `vscode`, `windsurf`, `codex`

Run `npx --package @fitchmultz/pi-mcp-adapter fitch-mcp-adapter init --dry-run` to list shared, native Pi (`.pi/mcp.json` and `<Pi agent dir>/mcp.json`), and host-specific configs. Omit `--dry-run` to add missing host imports to the adapter's global config. With a global npm install, use `fitch-mcp-adapter init`.

OpenCode V1 is loaded through an explicit `opencode` import or when host-config discovery is enabled. The adapter reads `mcp` entries from `$XDG_CONFIG_HOME/opencode/{opencode.json,opencode.jsonc}` (defaulting to `~/.config/opencode/{opencode.json,opencode.jsonc}`) and the nearest project `{opencode.json,opencode.jsonc,.opencode/opencode.json,.opencode/opencode.jsonc}`, with project fields taking precedence. It searches from the working directory up to the Git root, or just the working directory outside a repository. OpenCode V2, inline content, managed configs, and remote discovery are not supported.

### Project Config

Prefer `.mcp.json` for project-local shared MCP config. Use `.pi/fitch-mcp-adapter/mcp.json` only when you need an adapter-specific project override. Project files override both user-global shared MCP config and Pi global overrides.

## Usage

| Action                        | Example                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Discover and load typed tools | `tool_search({ query: "screenshot" })` (native Pi)                                                                      |
| Status                        | `mcp({ action: "status" })`                                                                                             |
| List server tools             | `mcp({ action: "list", server: "name", limit: 12, offset: 0 })`                                                         |
| Search without activation     | `mcp({ action: "search", query: "screenshot navigate", limit: 12 })`                                                    |
| Describe                      | `mcp({ action: "describe", tool: "tool_name", server: "name" })`                                                        |
| Instructions                  | `mcp({ action: "instructions", server: "name" })`                                                                       |
| Call                          | `mcp({ action: "call", tool: "tool_name", args: { key: "value" } })`                                                    |
| Connect or refresh            | `mcp({ action: "connect", server: "name", limit: 12, offset: 0 })`                                                      |
| List resources and templates  | `mcp({ action: "resources", server: "name" })`                                                                          |
| Read resource                 | `mcp({ action: "read-resource", server: "name", uri: "docs://guide" })`                                                 |
| List prompts                  | `mcp({ action: "prompts", server: "name" })` (omit `server` to list all known prompts)                                  |
| Get prompt                    | `mcp({ action: "get-prompt", server: "name", prompt: "brief", args: { topic: "mcp" } })`                                |
| Read saved result             | `mcp({ action: "read-result", ref: "/returned/result/path", path: "/structuredContent" })`                              |
| UI messages                   | `mcp({ action: "ui-messages" })`                                                                                        |
| Auth start                    | `mcp({ action: "auth-start", server: "name" })`                                                                         |
| Auth complete                 | `mcp({ action: "auth-complete", server: "name" })` after the browser callback, or supply `args: { redirectUrl: "..." }` |

`action` is required. Search requires `query`; describe/call require `tool`; list/connect/instructions/resources/auth require `server`; resource reads require `server` and `uri`; `get-prompt` requires `server` and `prompt`; saved-result reads require `ref`. Pass object `args`. Optional `server` disambiguates tool calls and descriptions, or connects on demand for `prompts`.

`connect` refreshes an already connected server, including tools, resources, prompts, and instructions. Server-scoped discovery connects that server if its catalog is unknown. Global search uses known catalogs and returns `coverage: { complete, knownServers, unknownServers }`; partial coverage is never presented as an exhaustive result. Gateway search defaults to compact summaries (`includeSchemas: false`, ~140 characters per tool); pass `includeSchemas: true` to include full schemas without activating functions, so it works for gateway-only hosts.

Gateway search ranks names, server names, descriptions, and parameter guidance using MiniSearch with plural/singular stemming and fuzzy matching. Catalog pages use item offsets: gateway search and lists default to 12; maximum 100. Follow the returned `nextOffset`. Saved-result readback uses character offsets instead. Native `tool_search` uses Pi's own ranking over the registered deferred tools.

An exact, case-sensitive public tool name ranks before lexical matches; with `server`, an exact original tool name also ranks first within that server. Unscoped original names do not select an account. All remaining matches retain MiniSearch order. Gateway search continuation and retry calls remain metadata-only.

Describe preserves the complete server descriptor, including JSON Schemas, annotations, `_meta`, `serverInstructions`, and extensions when present. Search and typed-tool discovery exclude app-only tools and resources. Legacy `<server>_<tool>`, `mcp__<server>_<tool>`, unambiguous bare `<tool>`, and hyphen/underscore aliases remain supported for compatibility; ambiguous names require an explicit server rather than executing an arbitrary match. When `server` is specified on `call` or `describe`, `tool_not_found` suggestions stay strictly within that server, and misses list any configured undiscovered servers.

The adapter adds a cache-stable `<mcp_servers>` system prompt section listing enabled servers not already represented by active `codemode` namespaces. It sorts servers by name and shows each configured `description` or a concise `serverInstructions` summary, even with `disableProxyTool: true`. It omits volatile connection counts and timestamps. Relevant `serverInstructions` also surface once per server when `tool_search` loads tools, in `describe` output, and via `action: "instructions"`.

Gateway and typed-tool cards render compactly in the terminal. A collapsed card shows the first three terminal-wrapped rows of long call arguments and of long result text, each followed by an ellipsis and Pi's `app.tools.expand` hint. Arguments that fit in five rows show whole. Expanding shows the arguments as formatted JSON, cut at 1,500 characters, and the guarded result. Pi's HTML export shows the arguments as an expanded card does, because an exported call cannot be expanded; an exported result keeps its collapsed and expanded forms. Structured data and saved-result references remain visible to the model.

## Commands

| Command                   | What it does                                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `/mcp`                    | Interactive panel and first-run onboarding surface                                                                         |
| `/mcp setup`              | Guided setup for imports, a minimal `.mcp.json`, curated known servers, RepoPrompt quick-add, and config-path inspection   |
| `/mcp tools [server]`     | List discovered real tools with estimated token counts (optionally for one server), excluding resource aliases             |
| `/mcp status`             | Show connection state, blocked/disabled servers, config issue counts, and separate tool/resource counts                    |
| `/mcp prompts`            | List all MCP prompts registered as slash commands                                                                          |
| `/mcp reconnect`          | Reconnect all active servers (skips disabled servers silently)                                                             |
| `/mcp reconnect <server>` | Connect or reconnect a single server                                                                                       |
| `/mcp disable <server>`   | Disable a server live in-session and persist to project-local `.pi/fitch-mcp-adapter/mcp.json`                             |
| `/mcp enable <server>`    | Enable a server live in-session, connect/register its tools, and update project overrides                                  |
| `/mcp reload`             | Reload the MCP config and runtime in interactive sessions                                                                  |
| `/mcp doctor [server]`    | Inspect config sources, provenance, validation errors/warnings, OAuth/keyring health, server status, `mcp.log`, and stderr |
| `/mcp logout <server>`    | Clear stored OAuth credentials for a server and disconnect it                                                              |
| `/mcp-auth`               | Open an OAuth server picker in interactive UI sessions                                                                     |
| `/mcp-auth <server>`      | OAuth setup for a specific server                                                                                          |

Unknown `/mcp <subcommand>` inputs print usage help instead of opening the interactive panel. Servers also write `notifications/message` log records into `<Pi agent dir>/mcp.log` (automatically rotating to `mcp.log.1` above 5 MiB).

If `settings.autoAuth` is `true`, `mcp({ action: "connect", server: "..." })`, gateway calls, and typed tool calls may run OAuth when needed, with at most one automatic auth attempt per invocation and one post-auth retry. Browser authorization requires an interactive host. Auth-only replacement preserves accepted work on the old client; ordinary `/mcp reconnect` and panel `ctrl+r` remain hard resets.

In interactive sessions, you can also authenticate from `/mcp` with `ctrl+a` or Enter on a server that needs auth. In remote/headless sessions, use the proxy tool's `auth-start` and `auth-complete` actions. Complete without arguments when the browser reaches Pi's callback, or paste the redirect URL when it cannot. `/mcp-auth` without a server only opens a picker in the interactive UI.

### MCP output schemas

Advertised tool `outputSchema` values support JSON Schema draft-07 and 2020-12. Unstamped schemas use the SDK's 2020-12 default. Returned `structuredContent` is validated against the advertised schema for both proxy and direct-tool calls. Every direct and deferred catalog tool declares a `CallToolResult` `outputSchema` (`{ content, structuredContent?, isError? }`) matching Pi's built-in MCP extension, embedding any server-declared `outputSchema` under `properties.structuredContent` with local JSON Pointer `$ref`s (`#`, `#/$defs/...`, `#/definitions/...`) relocated so they stay valid. Codemode scripts receive the full untruncated `CallToolResult` without `_meta` (even above 16 KiB), while session `details` and model-facing display text remain bounded. A `tool_result` hook that replaces only display content drops `structuredContent`. Model-facing display text appends pretty-printed `structuredContent` JSON whenever `structuredContent` is present and no text block in `content` already serializes an equal JSON value (including JSON primitives `null`, `false`, and `0`), or renders it as fallback text when `content` has no visible blocks; the complete raw result remains available in codemode and in retained `resultRef` readback.

## How It Works

- Active `mcp` gateway; pins are active direct tools; other typed schemas register deferred and load through native `tool_search` or run from `codemode`
- Lazy servers connect on selected discovery or calls; configured pins and eager/keep-alive servers can bootstrap intentionally
- Tool metadata is cached to disk so search/list/describe work without live connections
- Idle servers disconnect after 10 minutes (configurable), reconnect automatically on next use
- npx-based servers resolve to direct binary paths, avoiding an extra npm parent process
- Pi validates loaded typed-tool arguments against their schemas; gateway `call` also validates and coerces arguments locally against cached/live schemas before connecting, prompting, or dispatching
- Keep-alive servers get health checks and auto-reconnect
- `directTools` pins initial tools; search-driven selections persist separately on the native session branch
- Resources use explicit URI-based listing and reading, without synthetic function definitions

## Limitations

- The adapter does not manage shared server processes. Each Pi session starts its own stdio processes unless you configure an external [rmcp-mux service](#shared-mcp-processes-with-rmcp-mux).
- Compact MCP result rendering summarizes text, but inline images are still controlled by Pi's image display settings and may render below the compact text summary.
- Completed MCP sampling calls count toward Pi session usage, even if you decline to return the result to the server.
- MCP sampling support is text-only; context inclusion, tools, stop sequences, audio, and image content are rejected with explicit errors.
