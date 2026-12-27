# Development and releases

See [AGENTS.md](../AGENTS.md) for test ownership rules and [.github/workflows/ci.yml](../.github/workflows/ci.yml) for the hosted CI contract.

## Runtime ownership invariants

- **Session and handle lifetimes:** The host runtime owns tool/command registrations across session switches; handlers resolve current state on invocation and never reuse borrowed Pi UI or session handles after their runtime owner stops. Session approvals expire when state rebuilds (including `cwd` changes with server redefinition). `session_shutdown` and runtime-owner stop are idempotent.
- **Transport and catalog fencing:** Stdio sends stay owned until completion or confirmed process+pipe closure. Cancelling a startup turn cancels pending startup requests without tearing down the session. Startup and `list_changed` catalog updates read the SDK's generation-fenced response cache so out-of-order callbacks from retired clients cannot overwrite newer catalogs.
- **OAuth concurrency:** Concurrent auth starts for the same `(server, storageDir)` coalesce; a start for a different URL cancels and awaits the prior start; logout cancels unpublished starts before deleting credentials; concurrent callbacks share one code exchange.
- **UI server and SSE ordering:** Listener replacement closes any late-opening Glimpse window from a superseded slot. SSE and heartbeats open before the app iframe loads, buffer until `AppBridge` emits `initialized`, and deliver eager-mode initial input before buffered results.
- **SQLite config locks:** Runtime, CLI, and example config writers coordinate through persistent `<config-path>.lock.sqlite` (and `mcp-onboarding.json.lock.sqlite`) sidecars; never delete or replace lock sidecars while writers are active.
- **Generated artifacts:** `npm run generate:cache-schema` updates `metadata-cache-validator.ts` (`check:cache-schema` verifies freshness); `npm run build:browser` and `npm run build:bridge` update `host-browser.bundle.js` and `app-bridge.bundle.js` (`check:browser` and Vitest verify freshness).

## Local checks

Use Node `>=24.22.3 <25 || >=26.13.1` and the `packageManager` npm version declared in `package.json`:

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix examples/interactive-visualizer --ignore-scripts --no-audit --no-fund
npm run check
```

- `npm run check` builds the visualizer example and root `dist/`, then runs `format:check`, full `oxlint --deny-warnings .`, all four TypeScript projects (`typecheck:all`), `check:directives`, `check:policy`, `check:cache-schema`, `check:browser`, Vitest, and MCP conformance without stopping early on independent stage failures.
- `npm run check:quality` runs the non-writing quality, compiler, directive/policy, and bundle/schema freshness gates; `npm test` runs Vitest; `npm run check:compat` verifies native SDK/CLI identity, build, formatting, lint, typecheck, host-dependent Vitest suites, and packed-consumer loading (`/mcp` and `/mcp-auth` over RPC CLI with runtime-only dependencies).

## Strict quality adoption

[Strict Oxlint and Oxfmt v6.0](https://fitchhub.com/standards/oxlint-oxfmt/v6.0.md) is the baseline. Use the repository-root [lint](../.oxlintrc.json) and [format](../.oxfmtrc.json) configurations, including for the separately installed visualizer. Build before checking the consumer fixture: CI also checks the installed tarball outside the source tree, without adapter aliases. The two browser bundles are generated, not formatter inputs. The generated cache validator remains formatted, linted and compiled.

The test profile includes conformance and native host probes. The host identity, packed smoke and release-candidate assertions retain production size limits but use test predicate checking: Node's strict equality assertions compare actual paths, hashes and values even when their static types already match. Vitest runs both `.test.ts` and `.test-d.ts`; the suite mixes `expect` with tests using only `node:assert`, which Vitest's runtime assertion counter cannot count. Keep exact assertion names in the lint profile. See [operation-specific exceptions](quality-exceptions.md) for the remaining allowances.

**Verification at [a1d8633](https://github.com/fitchmultz/pi-mcp-adapter/commit/a1d863302de0fe7a2dd2a5ed1ba789bfe17c478d)** (Node 26.15.1, npm 12.2.3, Oxlint 1.98.0, tsrs 7.1.0-rc.5, Oxfmt 0.83.0, TypeScript 7.1.2):

- Compared `git ls-files` against `oxlint --debug=files .` and each project's `--showConfig` and `--listFilesOnly`. Of 480 JS/TS paths, only the two bundles were excluded. All 478 others were linted and compiled: 471 in the root graph and seven additional visualizer paths. All 43 JavaScript files had `checkJs`; all three handwritten declarations passed separately with `skipLibCheck: false`.
- Both clean installs, builds, lint, formatting, the four compiler projects, directive and policy checks, generator freshness and focused Vitest checks passed. Temporary probes caught floating Promises in the CLI, tooling and visualizer, a matcher-only test, and all 20 intended type errors with their directives removed. The [CI workflow](../.github/workflows/ci.yml) runs integrated host, package and protocol acceptance.

## Pi host qualification and automatic npm releases

The exact Pi development pins in `package.json` select the local test host. See the [minimum supported Pi version](reference.md#requirements) for the host requirement. CI qualifies both latest stable official Pi and Fitch Pi `main` (resolved once per workflow run using each host's complete SDK/CLI and `typebox` companion graph) alongside public-registry lockfile, published-declaration consumer, visualizer, and protocol conformance gates. Keep the locked `typebox` dev snapshot aligned with the locked `@earendil-works/*` dev cohort.

Merged user-facing changes on `main` publish automatically via the [shared release procedure](https://github.com/fitchmultz/.github/blob/main/docs/npm-releases.md) once full CI and `release-qualification.yml` pass on the retained tarball. Set repository variable `NPM_RELEASE_ENABLED` away from `true` to pause new release plans.

## Android/Termux source builds

On **Android/Termux arm64**, Git/source installs and type checks use the Android binary supplied by the locked TypeScript package. Other Android architectures still require an Android-native TypeScript compiler as `tsgo` on `PATH`. Published npm packages ship precompiled `dist/` and need no compiler at runtime.
