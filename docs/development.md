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

Use Node `>=24.22.3 <25 || >=26.13.1`, the `packageManager` npm version declared in `package.json`, `shellcheck` (`0.12.0`), and `actionlint` (`1.7.12`) on `PATH`:

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix examples/interactive-visualizer --ignore-scripts --no-audit --no-fund
npm run check
```

- `npm run check` builds the visualizer example and root `dist/`, then runs `format:check`, full `oxlint --deny-warnings .`, all four TypeScript projects (`typecheck:all`), `check:directives`, `check:policy`, `lint:shell`, `lint:workflows`, `check:cache-schema`, `check:browser`, Vitest, and MCP conformance without stopping early on independent stage failures.
- `npm run check:quality` runs the non-writing quality, compiler, directive/policy, and bundle/schema freshness gates; `npm test` runs Vitest; `npm run check:compat` verifies native SDK/CLI identity, build, formatting, lint, typecheck, host-dependent Vitest suites, and packed-consumer loading (`/mcp` and `/mcp-auth` over RPC CLI with runtime-only dependencies).

## Strict quality adoption

[Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md) and [Strict Oxlint and Oxfmt v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md) are the pinned baselines. Use the repository-root [lint](../.oxlintrc.json) and [format](../.oxfmtrc.json) configurations, including for the separately installed visualizer. Build before checking the consumer fixture: CI also checks the installed tarball outside the source tree, without adapter aliases. The two browser bundles are generated, not formatter inputs. The generated cache validator remains formatted, linted and compiled.

The test profile includes conformance and native host probes. The host identity, packed smoke and release-candidate assertions retain production size limits but use test predicate checking: Node's strict equality assertions compare actual paths, hashes and values even when their static types already match. Vitest runs both `.test.ts` and `.test-d.ts`; the suite mixes `expect` with tests using only `node:assert`, which Vitest's runtime assertion counter cannot count. Keep exact assertion names in the lint profile. Base rules disable `unicorn/require-post-message-target-origin` (no `Window.postMessage` callers exist in maintained source), and test and `test-d`/`spec-d` overrides disable `no-empty-function`. `QX-001` and `QX-012` are retired under `no-param-reassign` `props: false`; see [operation-specific exceptions](quality-exceptions.md) for the remaining allowances.

Reusable calls to first-party `fitchmultz/.github/.github/workflows/*.yml@main` stay at `@main` (each workflow self-checks out `job.workflow_sha`). `lint:workflows` invokes `actionlint` with `-shellcheck "$(command -v shellcheck)"` and `-ignore 'unexpected key "queue" for "concurrency" section'` to accept `concurrency.queue: max` in `.github/workflows/npm-version.yml`. CI installs checksum-verified `actionlint` v1.7.12 for its independent `npm run lint:workflows` step (so an `actionlint` download outage cannot skip `npm run check:quality`), and validates both lockfiles against `https://registry.npmjs.org` with Node instead of downloading `lockfile-lint` via `npx -y`. Both conformance scripts (`conformance/prepare-referee.sh` and `conformance/run.sh`) install `EXIT`, `INT` (130), and `TERM` (143) traps; `run.sh` owns and drains the process group (including foreground commands inside `prepare-referee.sh`) before removing temporary state, while `prepare-referee.sh` removes its referee tarball and verifies the pinned tarball SHA-256 checksum before extraction.

**Current toolchain and reproducible verification** (Node 26.15.1, npm 12.2.3, Oxlint 1.99.0, tsrs 7.1.0, Oxfmt 0.84.0, TypeScript 7.1.2, ShellCheck 0.12.0, actionlint 1.7.12):

- Reproduce source coverage by comparing `git ls-files` against `oxlint --debug=files .` and each TypeScript project's `--showConfig` and `--listFilesOnly`. The checked inventory excludes only the two generated bundles (`app-bridge.bundle.js`, `host-browser.bundle.js`); all 491 maintained JS/TS paths are linted and compiled (484 in `tsconfig.json` and 7 additional paths in `examples/interactive-visualizer/tsconfig.json`, with 211 tracked paths in `tsconfig.build.json`). All 44 JavaScript files compile with `checkJs: true`, and all 3 handwritten declarations (`__tests__/fixtures/android-keyring-binding.d.cts`, `cli.d.ts`, `npm-normalize-package-bin.d.ts`) compile separately under `tsconfig.declarations.json` with `skipLibCheck: false`.
- Reproduce shell and workflow checks with `npm run lint:shell` (3 scripts: `conformance/driver.sh`, `conformance/prepare-referee.sh`, `conformance/run.sh`) and `npm run lint:workflows` (4 workflows: `.github/workflows/ci.yml`, `npm-release.yml`, `npm-version.yml`, `release-qualification.yml`).
- Run `npm run generate:cache-schema` when SDK, Zod, or Oxfmt versions change (`metadata-cache-validator.ts` records Oxfmt `0.84.0`). Reproducible local acceptance commands are `npm run build`, `npm run format:check`, `npm run lint`, `npm run typecheck`, `node scripts/check-policy.mjs`, `node scripts/check-directives.mjs`, `npm run lint:shell`, `npm run lint:workflows`, and `npx vitest run __tests__/quality/policy.test.ts __tests__/quality/directive-policy.test.ts __tests__/index-lifecycle.test.ts`; the [CI workflow](../.github/workflows/ci.yml) records per-commit host, package, and protocol acceptance.

## Pi host qualification and automatic npm releases

The exact Pi development pins in `package.json` select the local test host. See the [minimum supported Pi version](reference.md#requirements) for the host requirement. CI qualifies both latest stable official Pi and Fitch Pi `main` (resolved once per workflow run using each host's complete SDK/CLI and `typebox` companion graph) alongside public-registry lockfile, published-declaration consumer, visualizer, and protocol conformance gates. Keep the locked `typebox` dev snapshot aligned with the locked `@earendil-works/*` dev cohort.

Merged user-facing changes on `main` publish automatically via the [shared release procedure](https://github.com/fitchmultz/.github/blob/main/docs/npm-releases.md) once full CI and `release-qualification.yml` pass on the retained tarball. Set repository variable `NPM_RELEASE_ENABLED` away from `true` to pause new release plans.

## Android/Termux source builds

On **Android/Termux arm64**, Git/source installs and type checks use the Android binary supplied by the locked TypeScript package. Other Android architectures still require an Android-native TypeScript compiler as `tsgo` on `PATH`. Because `tsrs` 7.1.0 publishes no `@tsrs/android-*` prebuild, `tsrs-lint` and `npm run lint` fail fast on Android/Termux rather than silently falling back to syntax-only lint, and `scripts/check-policy.mjs` fails fast when `node_modules/tsrs/package.json` or `node_modules/.bin/tsrs-lint` is missing; run full type-aware acceptance in CI or on a supported remote runner. Published npm packages ship precompiled `dist/` and need no compiler at runtime.
