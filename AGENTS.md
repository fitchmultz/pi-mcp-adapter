# Fitch MCP Adapter

## Overview

`@fitchmultz/pi-mcp-adapter` ships a compiled extension (`dist/index.js`), SDK exports (`dist/public-runtime.js`, `dist/public-types.js`, `dist/durable.js`), a Pi Roam Chord plugin (`roam/`, id `fitchmultz.mcpadapter`), and `fitch-mcp-adapter init` (`cli.js`). Install with `pi install npm:@fitchmultz/pi-mcp-adapter` or from Git. Official Pi and Fitch Pi 1.9.0+ own tool discovery and codemode. Load one adapter per host.

macOS, Linux, and Android/Termux are actively tested. Windows (`win32`) is supported on a best-effort basis and is not tested in CI. If you encounter a Windows issue, please [file an issue](https://github.com/fitchmultz/pi-mcp-adapter/issues) or open a PR.

## Architecture and code map

- Host: `index.ts:createMcpAdapter` constructs `host-runtime.ts:McpHostRuntime`. It installs Pi event handlers, coordinates startup, owns host options and OAuth runtime, and reconciles changes in working directory. `host-commands.ts` routes slash commands and panel actions.
- Session: `host-session.ts:HostSession` tracks the initialization promise, generation, phase, failure and active extension state. `runtime-owner.ts` scopes cancellation; `init.ts` and `lifecycle.ts` initialize and tear down session resources. Never publish late work into a replacement session.
- Discovery: `config-*.ts` handles source discovery, trust, precedence, validation and writes. `metadata-cache.ts` stores catalogs independently of live connections. `host-tools.ts`, `tool-registrar.ts` and `direct-tools.ts` expose typed tools; `host-gateway.ts:executeGateway` handles `mcp` actions defined in `gateway-arguments.ts`.
- Connection: `server-manager.ts:McpServerManager` coordinates per-server lifecycle, factories and callbacks. Follow `server-connection.ts` and `connection-*.ts` for handshake, transport, subscriptions and disposal. `session-recovery.ts` handles recovery; `mcp-auth*.ts` and `mcp-oauth-*.ts` handle credentials and authorization.
- Calls: inspect `proxy-*.ts`, `tool-approval.ts` and `mcp-output-*.ts` for dispatch, confirmation and saved results. `resource-tools.ts`, `prompts.ts` and `mcp-skills*.ts` expose server resources, commands and verified skills. `ui-*.ts` and `host-browser-*.ts` serve MCP Apps and track messages.
- Durable & Roam: `durable.ts` (`createDurableMcpAdapter`) exposes the standalone Pi-free `@fitchmultz/pi-mcp-adapter/durable` adapter (`durable-runtime.ts`, `durable-tools.ts`, `durable-prompt.ts`, `durable-types.ts`) for `@earendil-works/pi-durable`. `roam/` packages the Pi Roam Chord plugin (`roam/worker.ts`, `roam/server.ts`, `roam/transport-bridge.ts`, `roam/coexistence.ts`, `roam/status-worker.ts`, `roam/web.tsx`, `roam/status-pane.tsx`, `roam/tool-cards.ts`).

## Documentation map

- Human: [README](README.md), [reference and SDK](docs/reference.md), [OAuth](OAUTH.md), [visualizer](examples/interactive-visualizer/README.md).
- Agent (contributor/explorer): [development and releases](docs/development.md), [strict quality adoption and coverage](docs/development.md#strict-quality-adoption), [exception records](docs/quality-exceptions.md). Runtime skills and prompts come from servers, not bundled directories.

## Invariants and gotchas

- Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md) and [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md). Pinned standards versions and standing waivers live in [`.fitchhub/standards-record.json`](.fitchhub/standards-record.json).
- Before writing new code, search the repository for existing functions that already do what you need, and call them instead of writing your own.
- Test transport, delivery, and lifecycle contracts at the real HTTP, stdio, SDK, or host-event boundary; keep unit helper tests only for distinct validation or race conditions the real boundary cannot reach.
- Assert observable outcomes (served bundle bytes, received SSE events, callback results, and disk history) rather than fixture identity, source-string scans, conditional error acceptance, or mocks implementing the asserted deduplication.
- Preserve private disk permissions (`0600`/`0700`), UTF-8/character paging boundaries, ordered UI history, accepted-operation no-replay, native transport cancellation/drain, and occupied-port allocations (bind a separately allocated port; never silently skip on collision).
- Operation-bound lint exceptions live in `quality-exceptions.json` and [`docs/quality-exceptions.md`](docs/quality-exceptions.md). Full native `oxlint --deny-warnings .`, `scripts/check-directives.mjs`, `scripts/check-policy.mjs`, `scripts/check-size.sh` (`npm run check:size`), and `scripts/check-waivers.mjs` (`npm run check:waivers`) enforce coverage, size limits, and standing waivers. Keep `.gitattributes` and `.ignore` synchronized for generated artifacts. Preserve strict Node-only `/runtime` and `/durable` consumer checks, and update all shared workflow pins together.
- Keep `AGENTS.md` canonical: `scripts/check-policy.mjs` rejects a sibling `CLAUDE.md`. Preserve packaged docs asserted by `__tests__/packaging/package-manifest.test.ts`.

## Verification

- Fast feedback: `npm run format:check` for Markdown, `npm run check:quality` or `npm test` for focused changes.
- Install with the `packageManager` version in `package.json` (`npm ci --ignore-scripts --no-audit --no-fund` at root and `--prefix examples/interactive-visualizer`), then use `npm run check` as the full acceptance gate (`scripts/check.mjs all` runs the visualizer build, root `scripts/build.mjs`, quality, typecheck, directive, policy, `check:size`, `check:waivers`, shell/workflow, freshness, Vitest, and `test:conformance` checks). Run fast, focused checks locally and inspect the full required PR CI results. Run full suites and checks longer than 60 seconds locally only when equivalent remote coverage is unavailable or the check requires local hardware. Never edit source or tests while checks are running in that checkout.
- Host qualification and release invariants live in [`docs/development.md`](docs/development.md) and [`.github/workflows/ci.yml`](.github/workflows/ci.yml).
