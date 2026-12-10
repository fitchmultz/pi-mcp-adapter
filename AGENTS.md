# MCP adapter

## Test ownership

- Test transport, delivery, and lifecycle contracts at the real HTTP, stdio, SDK, or host-event boundary; keep unit helper tests only for distinct validation or race conditions the real boundary cannot reach.
- Assert observable outcomes (served bundle bytes, received SSE events, callback results, and disk history) rather than fixture identity, source-string scans, conditional error acceptance, or mocks implementing the asserted deduplication.
- Preserve private disk permissions (`0600`/`0700`), UTF-8/character paging boundaries, ordered UI history, accepted-operation no-replay, native transport cancellation/drain, and occupied-port allocations (bind a separately allocated port; never silently skip on collision).

## Verification and quality rules

- macOS, Linux, and Android/Termux are actively tested. Windows (`win32`) is supported on a best-effort basis and is not tested in CI. If you encounter a Windows issue, please [file an issue](https://github.com/fitchmultz/pi-mcp-adapter/issues) or open a PR.
- Follow the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md). Operation-bound lint exceptions live in `quality-exceptions.json` and [`docs/quality-exceptions.md`](docs/quality-exceptions.md), enforced by `scripts/check-directives.mjs` and `scripts/check-policy.mjs`. Scoped `lint:*` scripts never replace full native `oxlint --deny-warnings .`.
- Install with the `packageManager` version in `package.json` (`npm ci --ignore-scripts --no-audit --no-fund` at root and `--prefix examples/interactive-visualizer`), then run `npm run check` as the mandatory local acceptance gate (`scripts/check.mjs all` runs the visualizer build, root `scripts/build.mjs`, quality/typecheck/directive/policy checks, Vitest, OAuth tests, and `test:conformance`). Narrower commands such as `npm run check:quality` and `npm test` are for iteration feedback only and do not substitute for `npm run check`. Never edit source or tests while checks are running in that checkout.
- Host qualification and release invariants live in [`docs/development.md`](docs/development.md) and [`.github/workflows/ci.yml`](.github/workflows/ci.yml).
