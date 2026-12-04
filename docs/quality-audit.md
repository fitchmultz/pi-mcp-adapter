# Quality standard adoption

`fitchmultz/pi-mcp-adapter` applies the [Strict Oxlint and Oxfmt Engineering Standard v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md). The adapter supports Pi 1.8.0 and later, Node `>=24.22.3 <25 || >=26.13.1`, and npm `12.2.0` for development. The installed quality tools are Oxlint `1.96.0`, `tsrs` `7.1.0-beta.tsrs8`, Oxfmt `0.81.0`, and TypeScript `7.0.2`. Oxlint uses `tsrs-lint` for type-aware rules; `tsc` owns compilation. Earlier adoption and backend comparison evidence is in [PR #208](https://github.com/fitchmultz/pi-mcp-adapter/pull/208) and [PR #270](https://github.com/fitchmultz/pi-mcp-adapter/pull/270).

## Source profiles

- `.oxlintrc.json` checks implementation, scripts, tests, test support, and handwritten declarations. Conformance and `scripts/native-compat/` use the test profile because they run contract tests. Vitest is added only under `__tests__/`; the `correctness` category enables `vitest/no-standalone-expect`. The repository uses Vitest's native registrations, including `it.each`, and needs no custom test block names.
- The four root OAuth suites use the Section 6.4 aliased `node:test` profile. Only the native `nodeIt` and `nodeDescribe` imports can leave registration promises to Node. Nested context subtests and unrelated promises remain checked. The [registration comparison](quality-comparisons/node-registrations.md) records why top-level `await` would change hook timing.
- `tsconfig.json` checks root source, tests, tooling, and conformance, including maintained JavaScript. `tsconfig.build.json` emits the TypeScript distribution without browser source, tests, or scripts. `tsconfig.declarations.json` checks both handwritten declarations with `skipLibCheck: false`. `examples/interactive-visualizer/tsconfig.json` checks the example's source and scripts. The packed consumer fixture checks the published package entry points against real declarations.

## Stricter local checks and exceptions

- Section 9.5 preserves `max-params: 4` in production. It keeps internal signatures small without changing the published filter API or native Pi callback positions. [QX-022](quality-exceptions.md#qx-022-preserve-the-published-positional-filtering-api) and [QX-025](quality-exceptions.md#qx-025-implement-pis-five-position-tool-callbacks) bind the genuine five-position contracts to their exact declarations. The other production limits are complexity 10, depth 3, and 800 effective lines per file. Tests, negative type tests, and declarations have no file-length cap.
- `check:directives` binds approved disables to a file, rule, and exact operation in [`quality-exceptions.json`](../quality-exceptions.json). The generic JS plugin recipe checks directive format; it does not replace this operation binding or the negative TypeScript test policy. See [quality exceptions](quality-exceptions.md) for active decisions and evidence. Under v5.8, using `tsrs` and aliasing Node test-runner imports are standard behavior and require no exceptions.
- `check:policy` checks native lint file membership, compiler membership and declaration checking, the sampling allowance, formatter ignores, the production build's dependency boundary, and acceptance wiring. Oxlint resolves its own config through `--print-config`, including JSONC comments. This check does not compare the config to a copy of Appendix A.

## Formatting and generated outputs

`.oxfmtrc.json` owns formatting for maintained files, including package manifests. The only source exclusions are generated build, bundle, and conformance output and installed dependencies. `npm run check:cache-schema` compares the SDK-derived metadata cache validator with a fresh generation. `npm run check:browser` compares the checked-in browser host bundle with fresh esbuild output. The standalone bridge bundle is verified through its build and runtime test. The visualizer build owns its `dist/` output.

## Acceptance

Run `npm run check` after the two clean npm installs in [development and releases](development.md). The quality gate requires Oxfmt, full type-aware Oxlint, all four compiler projects, directive and coverage policy checks, and both freshness checks. The full aggregate builds both projects and also runs Vitest, the memory-only Node OAuth tests, and protocol conformance.

During adoption, use `oxlint --print-config`, `oxlint --debug=files .`, and scoped lint runs to verify native configuration and plugin composition. The v5.8 upgrade PR records local check results for its head revision. [CI](../.github/workflows/ci.yml) owns the hosted results, including the public-lockfile check, packed consumer types, and latest official and fork Pi qualification. The locked local Pi install is not latest-host qualification.
