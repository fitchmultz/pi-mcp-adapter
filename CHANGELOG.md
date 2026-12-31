# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## 9.0.42 - 2026-12-31

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(ci): check shared automation checkouts against the workflow pin (#418) ([b6c8fcd](https://github.com/fitchmultz/pi-mcp-adapter/commit/b6c8fcd75e7437de115f0f28fb22ea828b471d0a))

### What's Changed

- fix(ci): check shared automation checkouts against the workflow pin by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/418

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.41...v9.0.42

## 9.0.41 - 2026-12-31

<!-- npm-release:unreleased:start -->

- Node projects can import `/runtime` and `/durable` with strict TypeScript checks without adding browser globals.

<!-- npm-release:unreleased:end -->

- chore(standards): adopt FitchHub Agentic Engineering Baseline v1.8 and Oxlint/Oxfmt v6.4 (#414) ([97d351c](https://github.com/fitchmultz/pi-mcp-adapter/commit/97d351cdc95b1def100473911c4a77fe9c4a0ac6))

### What's Changed

- chore(standards): adopt FitchHub Agentic Engineering Baseline v1.8 and Oxlint/Oxfmt v6.4 by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/414
- fix(policy): use standard parsers for workflows, shell, and versions by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/415
- fix(release): await shared development host selection by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/416
- fix(types): keep Node consumers browser-free and pin release automation under Baseline 1.9 by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/417

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.40...v9.0.41

## 9.0.40 - 2026-12-30

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(roam): execution-machine-first remote mcp.json discovery, Elanor input token, and plugin requires (#401) ([df02b33](https://github.com/fitchmultz/pi-mcp-adapter/commit/df02b33c065cd61dfc08ddd2f5c5e7d518479b50))

### What's Changed

- fix(roam): execution-machine-first remote mcp.json discovery, Elanor input token, and plugin requires by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/401
- test: remove static Roam scans and deduplicate native Pi disable check by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/402
- perf: deduplicate startup catalog verification, branch scans, and unref stdio grace timer by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/403
- fix: harden output/logging, OAuth/credentials, and native Pi config/CLI (wave 1: 35 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/404
- fix: harden config-core, host session lifecycle, and startup metadata cache (wave 2: 37 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/405
- fix: harden commands/panels/dialogs and Pi Durable runtime/remote config (wave 3: 28 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/406
- fix: harden protocol interactions and credential/keyring storage (wave 4: 36 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/407
- fix: harden stdio, npx/uvx, HTTP/SSE transport, and connection lifecycle (wave 5: 37 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/408
- fix: harden interactive panels/commands and metadata-cache/skills/startup lifecycle (wave 7: 32 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/410
- fix: harden UI server/apps, SSE streams, interactive visualizer, CLI, and docs (wave 6: 35 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/409
- fix: harden server manager, callbacks, session recovery, and proxy/gateway dispatch (wave 8: 34 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/411
- fix: harden host runtime lifecycle, live reconcile, print bootstrap, and direct tools (wave 9: 20 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/412
- fix: harden Pi Roam plugin core, coexistence, transport bridge, status worker, settings, and web UI (wave 10: 34 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/413

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.39...v9.0.40

## 9.0.39 - 2026-12-29

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(roam): add native Global Settings screen and Pi Secrets vault storage (#398) ([815dc3c](https://github.com/fitchmultz/pi-mcp-adapter/commit/815dc3c38784650bed6887e0712f0890cae50da7))

### What's Changed

- feat(roam): add native Global Settings screen and Pi Secrets vault storage by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/398
- fix: keychain guidance, cancelled reconciles, stdio callback gate, and freeze docs by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/399
- fix(ci,roam): diff PR merge base via HEAD^1 and await settled worker status by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/400

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.38...v9.0.39

## 9.0.38 - 2026-12-29

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: allow Node 24 installs without support guarantee (#397) ([a63b32e](https://github.com/fitchmultz/pi-mcp-adapter/commit/a63b32ec95d104771111cc7f9002ed09489c8c55))

### What's Changed

- chore: allow Node 24 installs without support guarantee by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/397

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.37...v9.0.38

## 9.0.37 - 2026-12-28

<!-- npm-release:unreleased:start -->

- Roam workers now start from Git installs without a build step and use the SSH target's adapter configuration when present. Secret commands remain worker-owned.
- MCP panels keep your selection during reconnects, configuration edits preserve JSONC comments, and Durable and Roam sessions recover from failed connections without interrupting OAuth sign-in.

<!-- npm-release:unreleased:end -->

- fix: harden SSH cwd safety, OAuth catalog reuse, and MCP lifecycle recovery (#386) ([2d3eacd](https://github.com/fitchmultz/pi-mcp-adapter/commit/2d3eacd09832612489730c7615072de7b4495372))

### What's Changed

- fix: harden SSH cwd safety, OAuth catalog reuse, and MCP lifecycle recovery by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/386
- chore: migrate to FitchHub standards v1.5 / v6.2 by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/387
- feat: add pi-durable entrypoint and pi-roam plugin with 6-cell host compatibility by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/388
- fix: Durable/Roam resource coexistence, remote tilde cwd, and fallback Chord context by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/389
- fix: start Roam workers from Git and honor SSH target MCP settings by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/391
- perf: defer print-mode MCP catalog hydration and eliminate lossless cache/schema memory overhead by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/390
- Restore MCP discovery and calls in Roam SSH sessions by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/392
- chore(ci): move Node 24 runners and support docs to Node 26 by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/394
- Fix Roam active-session MCP startup status by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/393
- fix: dispatch print MCP prompts via native input transform and reconcile deferred print context by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/395
- Fix MCP adapter reliability, OAuth, Durable, Roam, UI, and TUI audit findings by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/396

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.36...v9.0.37

## 9.0.36 - 2026-12-27

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- ci: batch automatic npm versioning daily (PIF-450) (#381) ([702c6dd](https://github.com/fitchmultz/pi-mcp-adapter/commit/702c6dd43a89cd690e3a1bd271422d0d4ed8a2ac))

### What's Changed

- ci: batch automatic npm versioning daily (PIF-450) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/381
- fix(cache): clean up staging temp files on metadata write or rename failure (PIF-453) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/382
- fix: handle premature HTTP client aborts in ui-http readBody and align strict TS/compat checks (PIF-455) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/383
- perf: publish cached MCP catalogs before loading live services by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/384
- Add live MCP catalog freshness, catalogVersion detection, and private peer adoption by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/385

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.35...v9.0.36

## 9.0.35 - 2026-12-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: sync Pi and pi-mcp dependencies to 1.12.0 (PIF-447) (#380) ([864ba85](https://github.com/fitchmultz/pi-mcp-adapter/commit/864ba852ff7d0968f06bff8d1b063303368f7f55))

### What's Changed

- chore: sync Pi and pi-mcp dependencies to 1.12.0 (PIF-447) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/380

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.34...v9.0.35

## 9.0.34 - 2026-12-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: handle init --help without writing config, share host discovery paths, and update docs (#379) ([2b0c851](https://github.com/fitchmultz/pi-mcp-adapter/commit/2b0c851c8f92ad4b8a4d2562826d329c82fd309c))

### What's Changed

- fix: handle init --help without writing config, share host discovery paths, and update docs by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/379

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.33...v9.0.34

## 9.0.33 - 2026-12-21

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: sync Pi and pi-mcp dependencies to 1.11.0 (PIF-421) (#378) ([6424ae8](https://github.com/fitchmultz/pi-mcp-adapter/commit/6424ae845e0132426fb012c7f4a8c0e967b5f198))

### What's Changed

- chore: sync Pi and pi-mcp dependencies to 1.11.0 (PIF-421) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/378

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.32...v9.0.33

## 9.0.32 - 2026-12-21

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(working-session): defer entry media when walking saved owners (#377) ([49eaa11](https://github.com/fitchmultz/pi-mcp-adapter/commit/49eaa11ddc85820baaadc8c5ee0c24e622dfd4fe))

### What's Changed

- fix(working-session): defer entry media when walking saved owners by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/377

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.31...v9.0.32

## 9.0.31 - 2026-12-21

<!-- npm-release:unreleased:start -->

- Android/Termux can now save OAuth logins with Android Keystore through Termux:API. OAuth startup cleanup errors now include guidance for resolving credential storage failures.

<!-- npm-release:unreleased:end -->

- ci: fix release coverage Node 26 mismatch and parallelize host resolution (#375) ([bbda795](https://github.com/fitchmultz/pi-mcp-adapter/commit/bbda795b65019cf6d2be64b29dcf26581c9c2da1))

### What's Changed

- ci: fix release coverage Node 26 mismatch and parallelize host resolution by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/375
- Save MCP OAuth logins with Android Keystore in Termux by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/376

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.30...v9.0.31

## 9.0.30 - 2026-12-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Bundle MCP startup modules and skip redundant cache validation (#374) ([f9b58d7](https://github.com/fitchmultz/pi-mcp-adapter/commit/f9b58d7605c8a5f16027b92decd86b97b76c4303))

### What's Changed

- Bundle MCP startup modules and skip redundant cache validation by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/374

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.29...v9.0.30

## 9.0.29 - 2026-12-19

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Wait for Pi session cleanup and preserve tool deselections across hosts (#373) ([f06f42b](https://github.com/fitchmultz/pi-mcp-adapter/commit/f06f42b9835ac25fc8905445c74e59e21adde777))

### What's Changed

- Wait for Pi session cleanup and preserve tool deselections across hosts by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/373

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.28...v9.0.29

## 9.0.28 - 2026-12-18

<!-- npm-release:unreleased:start -->

- The adapter builds against Pi hosts with native audio, video and document attachments. MCP sampling remains text-only.

<!-- npm-release:unreleased:end -->

- Keep the MCP adapter compatible with Pi hosts that accept media attachments (#372) ([897d3e0](https://github.com/fitchmultz/pi-mcp-adapter/commit/897d3e05c360b964eb6b21bd57c1964b187b8671))

### What's Changed

- Keep the MCP adapter compatible with Pi hosts that accept media attachments by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/372

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.27...v9.0.28

## 9.0.27 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Adopt Strict Oxlint and Oxfmt v6 and update the MCP SDK and toolchain (#371) ([f5e1268](https://github.com/fitchmultz/pi-mcp-adapter/commit/f5e126860d69d7486313690f86ff13ddccc4a8bb))

### What's Changed

- Adopt Strict Oxlint and Oxfmt v6 and update the MCP SDK and toolchain by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/371

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.26...v9.0.27

## 9.0.26 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs: reference dotfiles install-typescript-native for Android tsgo (#369) ([0cdd3e5](https://github.com/fitchmultz/pi-mcp-adapter/commit/0cdd3e5df7b21b44e2eef0d76bf2ecd912b290a1))

### What's Changed

- docs: reference dotfiles install-typescript-native for Android tsgo by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/369
- Defer MCP connections, preserve frozen tools and reuse transport credentials by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/370

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.25...v9.0.26

## 9.0.25 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: slim startup module graph and defer cold gateway helpers (#368) ([30a20bf](https://github.com/fitchmultz/pi-mcp-adapter/commit/30a20bffb3edb2d45dedbde62f5250d80bf47ab4))

### What's Changed

- perf: slim startup module graph and defer cold gateway helpers by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/368

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.24...v9.0.25

## 9.0.24 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: tighten mcp gateway schema and cap codemode namespace summaries (#367) ([b1bc6ed](https://github.com/fitchmultz/pi-mcp-adapter/commit/b1bc6ed49b3ddeacb73714a271898ff326ea0751))

### What's Changed

- perf: tighten mcp gateway schema and cap codemode namespace summaries by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/367

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.23...v9.0.24

## 9.0.23 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: retire pre-9.0.22 compat shims, parallelize CI with release coverage reuse, and speed up Vitest (#366) ([844de51](https://github.com/fitchmultz/pi-mcp-adapter/commit/844de519038f5a32c0d1e0c48c8fd97648aab97b))

### What's Changed

- refactor: retire pre-9.0.22 compat shims, parallelize CI with release coverage reuse, and speed up Vitest by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/366

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.22...v9.0.23

## 9.0.22 - 2026-12-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs: explain MCP setup and map adapter ownership (#365) ([4d75b59](https://github.com/fitchmultz/pi-mcp-adapter/commit/4d75b59a159303f7d4041176e9bb4a328af75adc))

### What's Changed

- docs: clarify human README and add AGENTS.md architecture map by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/365

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.21...v9.0.22

## 9.0.21 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: simplify async cache lock defaults, WriteStream mcp.log, and metadata snapshots (#364) ([6aee4a2](https://github.com/fitchmultz/pi-mcp-adapter/commit/6aee4a2ad6d179528b398ae7709a16033091a370))

### What's Changed

- refactor: simplify async cache lock defaults, WriteStream mcp.log, and metadata snapshots by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/364

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.20...v9.0.21

## 9.0.20 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: eliminate 30s keep-alive ticks, preserve portable SSH across cwd changes, skip per-call deepEqual, and shrink cache/tool RSS (#363) ([562c822](https://github.com/fitchmultz/pi-mcp-adapter/commit/562c8220481cef8306872b968ee02108a566a7cc))

### What's Changed

- perf: eliminate 30s keep-alive ticks, preserve portable SSH across cwd changes, skip per-call deepEqual, and shrink cache/tool RSS by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/363

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.19...v9.0.20

## 9.0.19 - 2026-12-14

<!-- npm-release:unreleased:start -->

- On Fitch Pi, `tool_search`, `codemode`, and pinned MCP tools you turn off stay off across reloads and restarts, even before your next prompt. The adapter also respects `-name` exclusions (PIF-362).

<!-- npm-release:unreleased:end -->

- Keep deselected MCP discovery tools and pins off across reloads (PIF-362) (#362) ([dc94c8d](https://github.com/fitchmultz/pi-mcp-adapter/commit/dc94c8de3f96b0bf6b1e617d8d4a55901697a8d2))

### What's Changed

- Keep deselected MCP discovery tools and pins off across reloads (PIF-362) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/362

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.18...v9.0.19

## 9.0.18 - 2026-12-14

<!-- npm-release:unreleased:start -->

- A pinned MCP tool you removed from a session stays off when its expired catalog refreshes at startup or on first connection. You can still pin it again in `/mcp` (PIF-362).

<!-- npm-release:unreleased:end -->

- Keep removed MCP pins off when an expired catalog refreshes (PIF-362) (#361) ([33c642e](https://github.com/fitchmultz/pi-mcp-adapter/commit/33c642e6fb6a0ea71f6d54fbcec6f7ec83174e7a))

### What's Changed

- Keep removed MCP pins off when an expired catalog refreshes (PIF-362) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/361

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.17...v9.0.18

## 9.0.17 - 2026-12-14

<!-- npm-release:unreleased:start -->

- `tool_search` now keeps the connection hint when another session caches a server’s tools. It shows how to find a deferred `mcp` gateway and omits the command if the gateway is unavailable (PIF-360).

<!-- npm-release:unreleased:end -->

- Keep server connection hints accurate when another session updates the cache (PIF-360) (#360) ([795cd0b](https://github.com/fitchmultz/pi-mcp-adapter/commit/795cd0b5910e0e64e88bb8616e6a2d6b5e2b2802))

### What's Changed

- Keep server connection hints accurate when another session updates the cache (PIF-360) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/360

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.16...v9.0.17

## 9.0.16 - 2026-12-14

<!-- npm-release:unreleased:start -->

- When `tool_search` misses a full MCP tool name, it now shows how to connect the configured server if its catalog is not loaded yet (PIF-356).

<!-- npm-release:unreleased:end -->

- Show how to connect the requested server when a full MCP tool name is missing (PIF-356) (#359) ([e02cc17](https://github.com/fitchmultz/pi-mcp-adapter/commit/e02cc1755757d950e04e61ddd6e91e026f30f9aa))

### What's Changed

- Show how to connect the requested server when a full MCP tool name is missing (PIF-356) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/359

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.15...v9.0.16

## 9.0.15 - 2026-12-13

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep typing responsive while MCP tools load (MCP-233) (#358) ([7bde538](https://github.com/fitchmultz/pi-mcp-adapter/commit/7bde538469572dbfac90d196392bbcbe4707e282))

### What's Changed

- Keep typing responsive while MCP tools load (MCP-233) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/358

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.14...v9.0.15

## 9.0.14 - 2026-12-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Stop MCP startup when its Pi session is disposed (#357) ([2c9c2ad](https://github.com/fitchmultz/pi-mcp-adapter/commit/2c9c2ad22165afb0881fc99907071dc138d5a1b0))

### What's Changed

- Stop MCP startup when its Pi session is disposed by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/357

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.13...v9.0.14

## 9.0.13 - 2026-12-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: sync Pi and pi-mcp dependencies to 1.10.0 (PEA-246) (#355) ([8ac4b0c](https://github.com/fitchmultz/pi-mcp-adapter/commit/8ac4b0cee12493e841f1f3432b6a1ddbd10db280))

### What's Changed

- Sync Pi and pi-mcp dependencies to 1.10.0 (PEA-246) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/355
- Remove the unused MCP content transform by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/356

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.12...v9.0.13

## 9.0.12 - 2026-12-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(prepare): preserve package-lock.json during Git installs (#353) ([ca3fc2d](https://github.com/fitchmultz/pi-mcp-adapter/commit/ca3fc2d10bcdf66e98e8fb4c3d7d74491d6def6d))

### What's Changed

- fix(prepare): preserve package-lock.json during Git installs by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/353
- feat(sampling): omit temperature for gpt-6.3-astra by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/354

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.11...v9.0.12

## 9.0.11 - 2026-12-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: remove unused config, onboarding, and proxy helper exports (#352) ([95ef1f3](https://github.com/fitchmultz/pi-mcp-adapter/commit/95ef1f3dce7c3043a492d36e8c0c034e5cefc696))

### What's Changed

- refactor: remove unused config, onboarding, and proxy helper exports by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/352

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.10...v9.0.11

## 9.0.10 - 2026-12-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Remove redundant Pi version assertion from manifest test (#350) ([c6dc88a](https://github.com/fitchmultz/pi-mcp-adapter/commit/c6dc88a3d70d317ed0a59dc5d5672c77c2375ef8))

### What's Changed

- Remove redundant Pi version assertion from manifest test by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/350
- fix: honor npm local precedence/PATH/args, harden process-group termination, and stream large MCP output retention safely by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/351

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.9...v9.0.10

## 9.0.9 - 2026-12-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: upgrade Pi and pi-mcp dependencies to 1.9.1 (PEA-244) (#349) ([f5ee139](https://github.com/fitchmultz/pi-mcp-adapter/commit/f5ee139d38465015c59501be2d19bb093e361f41))

### What's Changed

- chore: upgrade Pi devDependencies to 1.9.1 by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/349

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.8...v9.0.9

## 9.0.8 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: bump minimatch to 11.0.12 (#348) ([2618c19](https://github.com/fitchmultz/pi-mcp-adapter/commit/2618c1962967e4fcff9a02ae196b20ed9d7b8a38))

### What's Changed

- chore: bump minimatch to 11.0.12 by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/348

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.7...v9.0.8

## 9.0.7 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Pin npm-normalize-package-bin to 6.0.0 (#347) ([f1c0313](https://github.com/fitchmultz/pi-mcp-adapter/commit/f1c0313682f11f0eff72ac964c66ade15a1092a9))

### What's Changed

- Pin npm dependencies exactly by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/347

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.6...v9.0.7

## 9.0.6 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Use npm-normalize-package-bin and match libnpmexec bin resolution rules (#346) ([abb57eb](https://github.com/fitchmultz/pi-mcp-adapter/commit/abb57eb7d044e9a7a7b217a5415be238d5e17fe8))

### What's Changed

- Use npm-normalize-package-bin and match libnpmexec bin resolution rules by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/346

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.5...v9.0.6

## 9.0.5 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Delegate multi-package and unmatched npm binaries (#345) ([4bb4921](https://github.com/fitchmultz/pi-mcp-adapter/commit/4bb49213aeb5b132c4d76066a49d543dc71bb19b))

### What's Changed

- Delegate multi-package and unmatched npm binaries by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/345

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.4...v9.0.5

## 9.0.4 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Fix Windows MCP executable and secret helper supervision (#344) ([fe8101a](https://github.com/fitchmultz/pi-mcp-adapter/commit/fe8101a66ba6ff95fa02bc3d492d8b5e7da5f9db))

### What's Changed

- Fix Windows MCP executable and secret helper supervision by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/344

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.3...v9.0.4

## 9.0.3 - 2026-12-10

<!-- npm-release:unreleased:start -->

- Restore best-effort Windows installation and stdio support, including npm command wrappers.

<!-- npm-release:unreleased:end -->

- Bump interactive-visualizer example chart.js to 4.6.3 (#342) ([f29b2b6](https://github.com/fitchmultz/pi-mcp-adapter/commit/f29b2b608ede898ee79011eff88afe0d056ecc12))

### What's Changed

- Bump interactive-visualizer example chart.js to 4.6.3 (PEA-243) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/342
- Restore best-effort Windows support by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/343

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.2...v9.0.3

## 9.0.2 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: refresh MCP dependencies and remove Windows remnants (#341) ([7add531](https://github.com/fitchmultz/pi-mcp-adapter/commit/7add5319c595981db7958b436a6a550ac4081108))

### What's Changed

- Refresh MCP dependencies and remove Windows remnants by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/341

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v9.0.1...v9.0.2

## 9.0.1 - 2026-12-10

<!-- npm-release:unreleased:start -->

- Breaking: Declare supported operating systems as macOS, Linux, and Android (`"os": ["darwin", "linux", "android"]`); npm now rejects unsupported Windows installs with `EBADPLATFORM` (PEA-243).
- MCP panels show key names such as `up`, `down`, and `enter` in their shortcut hints (PEA-243).

<!-- npm-release:unreleased:end -->

- Reuse Pi’s MCP schema and server summary helpers (#340) ([71e7298](https://github.com/fitchmultz/pi-mcp-adapter/commit/71e7298b27f1993852a347c4d6988d45e1271cb2))

### What's Changed

- Reuse Pi’s MCP schema and server summary helpers by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/340

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.90...v9.0.1

## 8.0.90 - 2026-12-09

<!-- npm-release:unreleased:start -->

- Pi 1.9.0 is now required. Codemode lists MCP servers with concise summaries and can call tools whose parameter names providers reject (PEA-243).
- Malformed OAuth callback URLs return a 400 response (PEA-243).
- The helper no longer copies pre-v5 files or credentials. Re-add servers and sign in again if you still use pre-v5 state (PEA-243).

<!-- npm-release:unreleased:end -->

- Adopt Pi 1.9.0 floor, codemode namespace summaries, and MCP schema declarability (PEA-243) (#339) ([741084f](https://github.com/fitchmultz/pi-mcp-adapter/commit/741084f6594ed8fe082dbfd132ff5dafb81dcbf0))

### What's Changed

- Adopt Pi 1.9.0 floor, codemode namespace summaries, and MCP schema declarability (PEA-243) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/339

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.89...v8.0.90

## 8.0.89 - 2026-12-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(gateway): omit top-level null args before validation (#338) ([319e075](https://github.com/fitchmultz/pi-mcp-adapter/commit/319e07528cb5db90f37c133a8002a7fb15f9e846))

### What's Changed

- fix(gateway): omit top-level null args before validation by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/338

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.88...v8.0.89

## 8.0.88 - 2026-12-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(sampling): accept non-false supportsTemperature values including effort-none (#337) ([35341f5](https://github.com/fitchmultz/pi-mcp-adapter/commit/35341f55aae636ed86f456ff3fc52ebf4b0f4e0a))

### What's Changed

- fix(sampling): accept non-false supportsTemperature values including effort-none by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/337

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.87...v8.0.88

## 8.0.87 - 2026-12-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(deps): upgrade cross-spawn to 8.0.0 and drop @types/cross-spawn (#336) ([1b62c24](https://github.com/fitchmultz/pi-mcp-adapter/commit/1b62c24b730912e35b36665c3719d8948383adbe))

### What's Changed

- chore(deps): upgrade cross-spawn to 8.0.0 and drop @types/cross-spawn by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/336

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.86...v8.0.87

## 8.0.86 - 2026-12-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(docs): audit, enforce, and ablate unstructured agent docs (#334) ([303ccdb](https://github.com/fitchmultz/pi-mcp-adapter/commit/303ccdbe830c5ee7a244b9aebc1bed15781f5e27))

### What's Changed

- chore(docs): audit, enforce, and ablate unstructured agent docs by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/334
- chore(deps): bump cross-spawn to 7.1.2 and override minimatch to 11.0.10 by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/335

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.85...v8.0.86

## 8.0.85 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor(working-session): adopt ctx.getPendingTools and deduplicate prefix matching (#332) ([3a3175b](https://github.com/fitchmultz/pi-mcp-adapter/commit/3a3175bc6cf96ef43fa4632574e7994ce8d82fc5))

### What's Changed

- refactor(working-session): adopt ctx.getPendingTools and deduplicate prefix matching by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/332

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.84...v8.0.85

## 8.0.84 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(stdio): probe browser-OAuth mcp-remote in place under protocolVersion auto (#333) ([7fb5be8](https://github.com/fitchmultz/pi-mcp-adapter/commit/7fb5be8b064422bc34c834dda3baf31b4926221b))

### What's Changed

- fix(stdio): probe browser-OAuth mcp-remote in place under protocolVersion auto by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/333

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.83...v8.0.84

## 8.0.83 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(stdio): fail fast when mcp-remote requires interactive OAuth sign-in (#331) ([c37e9d6](https://github.com/fitchmultz/pi-mcp-adapter/commit/c37e9d6ab88403d1611c2a5afb848c148c884c83))

### What's Changed

- fix(stdio): fail fast when mcp-remote requires interactive OAuth sign-in by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/331

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.82...v8.0.83

## 8.0.82 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: auto-reconnect missing saved MCP tools on restored working sessions (MCP-231) (#327) ([7a6cb8d](https://github.com/fitchmultz/pi-mcp-adapter/commit/7a6cb8d58a9aacf5d9c3e09c96f6fce45fbc14d8))

### What's Changed

- fix: auto-reconnect missing saved MCP tools on restored working sessions (MCP-231) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/327

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.81...v8.0.82

## 8.0.81 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: surface tool_search instructions, clarify uncached servers, and warm deferred modules (MCP-232) (#330) ([bd0b78c](https://github.com/fitchmultz/pi-mcp-adapter/commit/bd0b78c06c41d967b95f8bf28da9004cb472ab00))

### What's Changed

- fix: surface tool_search instructions, clarify uncached servers, and warm deferred modules (MCP-232) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/330

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.80...v8.0.81

## 8.0.80 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: eliminate metadata cache cwd misses, frozen-pin stalls, trust/OAuth friction, and read-result envelope field drops (#329) ([b7f7f13](https://github.com/fitchmultz/pi-mcp-adapter/commit/b7f7f1382a2257d1df899c0f36231c491636cb42))

### What's Changed

- fix: portable global stdio cache, frozen pins, change_dir trust, mcp-remote gating, and read-result fields by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/329

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.79...v8.0.80

## 8.0.79 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Let MCP tools run while skills verify (MCP-227) (#326) ([8fbd004](https://github.com/fitchmultz/pi-mcp-adapter/commit/8fbd004032d5205442c50a8210451059d00ca623))

### What's Changed

- Let MCP tools run while skills verify (MCP-227) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/326

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.78...v8.0.79

## 8.0.78 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Restore deferred MCP tools after a cache upgrade (MCP-226) (#325) ([dbde6dd](https://github.com/fitchmultz/pi-mcp-adapter/commit/dbde6dde237163b7e226407507355d03466052a2))

### What's Changed

- Restore deferred MCP tools after a cache upgrade (MCP-226) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/325

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.77...v8.0.78

## 8.0.77 - 2026-12-05

<!-- npm-release:unreleased:start -->

- Resolve the execution directory only once per MCP invocation on Fitch Pi. Tool hooks and project reconciliation use the same directory even if the session switches directories mid-call.

<!-- npm-release:unreleased:end -->

- fix: avoid invoking Fitch Pi executionCwd getter when snapshotting context (MCP-224) (#324) ([e60f63f](https://github.com/fitchmultz/pi-mcp-adapter/commit/e60f63f0b0df787730c9650e5de022264cc1d4b9))

### What's Changed

- fix: snapshot Fitch Pi executionCwd without extra resolver lookup (MCP-224) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/324

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.76...v8.0.77

## 8.0.76 - 2026-12-04

<!-- npm-release:unreleased:start -->

- Keep age-expired tool schemas for unchanged lazy servers discoverable without an eager connection; refresh them on the next connection. Discard cached metadata when the server configuration changes (MCP-224).
- Serialize `mcp-remote` stdio handshakes sharing a positional OAuth callback port across in-process sessions, including when a queued connection is cancelled. `/mcp doctor` and OAuth startup errors report shared-port conflicts (MCP-224).
- Use one execution directory per MCP invocation. Surface directory-owner errors and require Pi project trust for project config in a newly selected directory (MCP-224).

<!-- npm-release:unreleased:end -->

- fix: keep stale cached MCP schemas deferred, serialize shared callback ports, and honor active cwd (MCP-224) (#323) ([294e57c](https://github.com/fitchmultz/pi-mcp-adapter/commit/294e57c73bcdb1544d1360d837a9db1e2826e7dd))

### What's Changed

- fix: keep stale cached MCP schemas deferred, serialize shared callback ports, and honor active cwd (MCP-224) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/323

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.75...v8.0.76

## 8.0.75 - 2026-12-04

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: read session branch metadata without hydrating archived images (#322) ([0bf427e](https://github.com/fitchmultz/pi-mcp-adapter/commit/0bf427e467cbe86047ad2c40a29b3b00967938f0))

### What's Changed

- perf: read session branch metadata without hydrating archived images by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/322

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.74...v8.0.75

## 8.0.74 - 2026-12-04

<!-- npm-release:unreleased:start -->

- Match Pi 1.8.0's native MCP protocol choices. Native stdio `auto` starts with `initialize` in one process instead of spawning a probe.
- Use Shift+Backspace to delete a character in MCP panel name and description searches.

- Require Pi 1.8.0 or later, and record MCP `sampling/createMessage` model usage on the active session through `pi.appendUsage()` (`kind: "mcp_sampling"`, `note: serverName`) (PEA-241).

<!-- npm-release:unreleased:end -->

- fix: anchor keep-alive and idle deadlines across unrelated connection changes (#311) ([3520947](https://github.com/fitchmultz/pi-mcp-adapter/commit/35209477985cda3474e02d4fc5a9031d63373853))

### What's Changed

- fix: anchor keep-alive and idle deadlines across unrelated connection changes by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/311
- Render non-duplicate structuredContent inline and spill via output guard (MCP-220) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/312
- Simplify structuredContent JSON deduplication (MCP-220) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/313
- Adopt Pi 1.8.0 keys and MCP protocol selection (PEA-241) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/314
- fix: preserve outputSchema boundaries and RFC 6749-encode OAuth basic credentials (MCP-221) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/315
- fix: unwrap JSON-in-text for read-result fields/pointers and preserve escaped \= in prompt args (MCP-222) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/316
- fix: keep wildcard pi-tui peer, call appendUsage directly, and delete full graphemes (PEA-241) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/317
- refactor: use pi-tui Input and Focusable in McpPanel (PEA-241) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/318
- refactor: use URLSearchParams in OAuth basic auth and align result schema relocation (MCP-221) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/319
- ci: standardize fleet automation refs and Node tooling by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/320
- perf: defer heavy MCP SDK, OAuth, search, and runtime modules past cold startup (MCP-223) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/321

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.73...v8.0.74

## 8.0.73 - 2026-12-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Adopt Strict Oxlint and Oxfmt Standard v5.8 (#310) ([03c6e91](https://github.com/fitchmultz/pi-mcp-adapter/commit/03c6e91c50fd9ea110425634c2a5d4a3e335467d))

### What's Changed

- Adopt Strict Oxlint and Oxfmt Standard v5.8 by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/310

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.72...v8.0.73

## 8.0.72 - 2026-12-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Reduce idle MCP work and reuse retained output (MCP-219) (#309) ([1add3f3](https://github.com/fitchmultz/pi-mcp-adapter/commit/1add3f3123e6d87fd8f9c276f1ae65f0b4c8e31d))

### What's Changed

- Reduce idle MCP work and reuse retained output (MCP-219) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/309

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.71...v8.0.72

## 8.0.71 - 2026-12-01

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Fix standalone /runtime startup without optional TypeBox peer (MCP-217) (#308) ([e0434eb](https://github.com/fitchmultz/pi-mcp-adapter/commit/e0434eb08b003b722369896dd7ad4e9866d1bec6))

### What's Changed

- Fix standalone /runtime startup without optional TypeBox peer (MCP-217) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/308

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.70...v8.0.71

## 8.0.70 - 2026-11-28

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Fix TUI log leakage and skills/list Method not found handling (MCP-216) (#307) ([5cf0372](https://github.com/fitchmultz/pi-mcp-adapter/commit/5cf03725c60eef25efa0b4d018f0504c7b9612bc))

### What's Changed

- Fix TUI log leakage and skills/list Method not found handling (MCP-216) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/307

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.69...v8.0.70

## 8.0.69 - 2026-11-28

<!-- npm-release:unreleased:start -->

### Added

- Mouse wheel navigation and click-to-select rows in the MCP panels in Pi's fullscreen terminal mode.

<!-- npm-release:unreleased:end -->

- Add mouse navigation to MCP panels (#306) ([f5e32ce](https://github.com/fitchmultz/pi-mcp-adapter/commit/f5e32ce5bf8c0f55c197f52d77f3929f15ee7749))

### What's Changed

- Add mouse navigation to MCP panels by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/306

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.68...v8.0.69

## 8.0.68 - 2026-11-27

<!-- npm-release:unreleased:start -->

- Raise the Pi support floor to `1.7.0`.

<!-- npm-release:unreleased:end -->

- chore: raise Pi floor to 1.7.0 (PEA-240) (#305) ([4bd9d6c](https://github.com/fitchmultz/pi-mcp-adapter/commit/4bd9d6c1ba90543e3142e23e9b405f2555b5c961))

### What's Changed

- chore: raise Pi floor to 1.7.0 (PEA-240) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/305

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.67...v8.0.68

## 8.0.67 - 2026-11-27

<!-- npm-release:unreleased:start -->

### Fixed

- Kept `lazy` and `lazy-keep-alive` MCP servers disconnected at startup and during live config reconciliation on fresh sessions even when verified skills were previously cached, while preserving verified skills discovered on demand across `/reload` without reconnecting the lazy server (`eager` and `keep-alive` servers continue to verify and expose skills at startup).

<!-- npm-release:unreleased:end -->

- fix: keep lazy servers disconnected at startup despite cached skills (#304) ([2cef369](https://github.com/fitchmultz/pi-mcp-adapter/commit/2cef36901526de183a2ca834881c8b6d9a671e2c))

### What's Changed

- fix: keep lazy servers disconnected at startup despite cached skills by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/304

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.66...v8.0.67

## 8.0.66 - 2026-11-27

<!-- npm-release:unreleased:start -->

- **Breaking (v9):** Direct and deferred catalog MCP tools now declare a `$ref`-safe `CallToolResult` `outputSchema` (`{ content, structuredContent?, isError? }`) matching Pi's built-in MCP extension and return the full untruncated `CallToolResult` (with `_meta` stripped) in `AgentToolResult.structuredContent`. Codemode scripts receive the complete result in one call even above the 16 KiB `detailsMaxBytes` limit while session `details` and model-facing `content` remain bounded; non-provider direct-tool failures reject in codemode instead of returning an `mcpAdapter` omission receipt. Gateway `mcp({ action: "call", ..., format: "structured" })` also bypasses the 16 KiB details cliff while keeping `details.mcpResult` bounded and `resultRef` available for `read-result`.
- Remove the per-tool `Codemode:` boilerplate from catalog tool descriptions (saving ~65 tokens per tool and eliminating BM25 noise in `tool_search`) and attach `namespace.aliases` (server name) and optional `namespace.description` (including translated `.pi/mcp.json` server descriptions) so `describeNamespace("<server>")` and `searchTools(..., { namespace: "<server>" })` work natively.
- Deduplicate `content` vs `structuredContent` in `resolveMcpResultContent` so `structuredContent` is rendered as fallback text only when `content` has no visible blocks (matching Pi's built-in MCP extension), while keeping `structuredContent` intact in codemode `CallToolResult` payloads and retained `resultRef` artifacts.
- Remove the redundant 14-branch `allOf` (`if`/`then`/`not`) from `gatewayParameters` (saving ~392 tokens per turn) while enforcing every action-level required field, page limit, `format`, and `readAll` constraint in `prepareGatewayArguments` and `parseGatewayArguments` with clear human-readable errors.

- **Breaking (v9):** Default `toolPrefix` changes from `"server"` to `"mcp"`, emitting `mcp__<server>__<tool>` (fixing the previous single-underscore `mcp__<server>_<tool>` separator bug) to align with Pi's built-in MCP naming. Explicit `"server"`, `"short"`, and `"none"` prefix modes remain supported opt-outs; `getToolNameCandidates` and gateway `call`/`describe` keep backward-compatible resolution for legacy `<server>_<tool>`, `mcp__<server>_<tool>`, and unambiguous bare `<tool>` names. Every formatted tool name is sanitized to `[A-Za-z0-9_-]` and capped at 64 characters with a deterministic hash suffix; colliding tools receive deterministic hash suffixes instead of being dropped.
- **Breaking (v9):** Gateway `mcp({ action: "search" })` now defaults `includeSchemas` to `false`, returning compact ~140-character summaries instead of full JSON Schema dumps (`includeSchemas: true` still returns full schemas).
- Publish a cache-stable `<mcp_servers>` system prompt section in `before_agent_start` (sorted enabled servers with configured `description` or one-line `serverInstructions` summary, even when `disableProxyTool: true`) without volatile connection counts or timestamps, and surface `serverInstructions` once per server when `tool_search` loads tools (truncated to the section cap with an `instructions` pointer if larger) or in full trimmed form when `mcp({ action: "describe" })` inspects a tool.
- Scope `tool_not_found` suggestions strictly to `server` when specified, add undiscovered-server hints to `call`/`describe` misses, and upgrade `search-ranking.ts` with plural/singular stemming, fuzzy search matching, `serverName` indexing, and `"OR"` suggestion fallback.
- Validate and coerce gateway `call` arguments locally via Pi's native `validateToolArguments` before connecting, prompting, or dispatching; always append `Expected parameters:` on JSON-RPC `-32602` input errors and check all text blocks on `isError: true` responses; expand `formatSchema` for local `$ref`/`$defs`/`definitions`, `allOf`, root `anyOf`/`oneOf`, and `additionalProperties`; normalize direct-tool `inputSchema` objects to guarantee `{ type: "object", properties: {} }`.
- Keep pinned/active tools frozen under `freezeDirectTools: true` while still refreshing non-active deferred catalog tools on reconnect/`tools/list_changed`, await cold-cache `directTools` configured in `mcp.json` at startup before turn 1, and include `oauth` settings in `computeServerHash` so OAuth changes invalidate stale cache entries.

<!-- npm-release:unreleased:end -->

- feat(codemode): first-class CallToolResult parity and token efficiency (MCP-208) (1/2) (#297) ([16c7049](https://github.com/fitchmultz/pi-mcp-adapter/commit/16c7049d659e84598dc9925de59cb673a3407496))

### What's Changed

- feat(codemode): first-class CallToolResult parity and token efficiency (MCP-208) (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/297
- feat(discovery,naming): default mcp__ naming, <mcp_servers> prompt, search and validation upgrades (2/2) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/299

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.65...v8.0.66

## 8.0.65 - 2026-11-27

<!-- npm-release:unreleased:start -->

- Exposed verified MCP Skills (SEP-2640) automatically into Pi `resources_discover` (default on via `settings.exposeSkills` and per-server `exposeSkills`, gated on project trust, strict bundle/file verification, private temp storage, and cleanup across disconnect/reload/cwd changes), surfaced skill counts in status snapshots/metadata, and serialized concurrent `approveTools` confirmations while marking denied and headless-blocked approvals `isError: true`.
- Improved MCP sampling (`modelPreferences` cost/speed/intelligence priority scoring, `model.compat?.supportsTemperature`, and `ProtocolError` codes without `sampling.tools`) and elicitation (memoized Ajv schema validator, direct input without single-option `"Enter value"` select prompts, host `openBrowser`/`BROWSER` routing, and RPC URL elicitation support).
- Exported `loadMcpConfig`, `getMcpDiscoverySummary`, and `getServerProvenance` from `@fitchmultz/pi-mcp-adapter/runtime`, removed runtime `zod` schema re-exports from `@fitchmultz/pi-mcp-adapter/types`, aligned `cli.js` discovery with `.pi/mcp.json`, `~/.pi/agent/mcp.json`, and git-root `opencode.json`, and isolated per-server errors in legacy OAuth migration.

<!-- npm-release:unreleased:end -->

- feat(skills,sdk): add SEP-2640 verified MCP skills and polish sampling, elicitation, approvals, and SDK exports (MCP-215) (#302) ([472f24d](https://github.com/fitchmultz/pi-mcp-adapter/commit/472f24d98b66fd481e1ee15ecf31d67c6bbfdb8d))

### What's Changed

- feat(skills,sdk): add SEP-2640 verified MCP skills and polish sampling, elicitation, approvals, and SDK exports (MCP-215) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/302

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.64...v8.0.65

## 8.0.64 - 2026-11-26

<!-- npm-release:unreleased:start -->

- Fixed `/mcp status` subcommand routing so it always prints status directly without opening the interactive panel, replaced unknown subcommand fallthrough with `/mcp` usage help, and added `/mcp reload`, `/mcp tools [server]`, and `/mcp doctor [server]` with tab completions.
- Applied `/mcp disable <server>` and `/mcp enable <server>` live in-session while persisting project overrides, skipped disabled servers silently on bare `/mcp reconnect`, unified `applyConnectionMetadata` (`resourceCounts` + metadata sync), and deduplicated config loading/snapshot discovery across `config.ts`, `config-disabled.ts`, and `commands.ts` to avoid redundant disk reads per `/mcp` open.
- Switched config validation (`config-diagnostics.ts` and `config-imports.ts`) to isolate invalid server entries and individual settings rather than dropping entire config files, reporting structured validation errors/warnings (`configErrors`) for malformed entries, unknown/typo keys, bad `imports`, and invalid numeric bounds in startup notices, `/mcp`, `/mcp status`, and `/mcp doctor`.
- Added `<agentDir>/mcp.log` logging with 5 MiB `.1` rotation for `notifications/message`, fixed `mcp-trace.ts` (`durationMs` actual RPC round-trip latency, `relatedRequestId` propagation, string JSON-RPC ID preservation, and non-clobbering initialization on explicit `trace.file`), and polished `/mcp` panels to use Pi `theme` tokens, pause the 60s auto-close timer when busy or dirty, retain matching undiscovered/failed servers in search, ignore `Space` on disabled servers, and display per-server and per-tool token estimates (while untrusted project `blocked` servers render in `/mcp status` and `/mcp doctor`).

<!-- npm-release:unreleased:end -->

- fix(commands,config,obs): fix /mcp status routing, live enable/disable, per-entry validation, and operator observability (MCP-214) (#303) ([c5d5f38](https://github.com/fitchmultz/pi-mcp-adapter/commit/c5d5f38f7c36af5f19ac2a26a34b15098206348f))

### What's Changed

- fix(commands,config,obs): fix /mcp status routing, live enable/disable, per-entry validation, and operator observability (MCP-214) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/303

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.63...v8.0.64

## 8.0.63 - 2026-11-26

<!-- npm-release:unreleased:start -->

- Serialize concurrent OAuth token refreshes inside a session and across Pi processes with compare-and-swap token invalidation so rotating refresh tokens are not wiped by parallel 401 races.
- Preserve existing `refreshToken` and `scope` when a same-issuer refresh response omits them per RFC 6749 §6.
- Cache valid OAuth tokens in memory, proactively refresh expiring tokens 60 seconds before expiry, and avoid escalating absent credential reads to exclusive write locks unless a matching legacy source needs migration.
- Wait up to 2.5 seconds on contended OAuth credential storage locks via Node SQLite `busy_timeout` instead of failing immediately.
- Automatically reconnect `needs-auth` HTTP servers when another Pi session stores fresh OAuth credentials for that server.
- Harden OAuth callback URL parsing against missing or malformed `Host` headers, route auto-auth browser URLs through Pi UI notifications, honor caller abort on deduplicated `authenticate()` waits, replace stale pending auth flows on widened `insufficient_scope` challenges, skip redundant discovery probes when challenge metadata is already present, and observe OAuth challenges on legacy SSE servers.

- Decouple `requestTimeoutMs` from pre-dispatch session recovery, automatic OAuth flows, `McpToolCallEvent.signal` (which now reflects caller/owner cancellation only), and modern multi-round-trip input fulfillment (elicitation/sampling), enable SDK `resetTimeoutOnProgress` so active progress notifications keep long-running MCP calls alive, stream single-line MCP progress and connect/auth phase updates to Pi tool UI via `onUpdate`, and improve timeout error messages with server, tool, effective timeout duration, and `requestTimeoutMs` guidance.

- Stop `keep-alive` health checks from repeatedly hammering servers awaiting OAuth authentication (`needs-auth`) or firing false reconnect notifications, run keep-alive reconnects concurrently without stalling idle shutdowns, apply bounded exponential backoff to failing keep-alive reconnects, and route reconnect diagnostics through debug logging instead of raw `console.error`.
- Retain a bounded, sanitized `stderr` tail on live stdio connections so mid-session crashes and transport errors surface the server's process output instead of bare `"Connection closed"` messages.
- Decouple exponential lazy-connect backoff (2s → 10s → 30s → 60s) from failure-reason retention so the last error remains visible in `mcp({ action: "status" })` after backoff expires, and surface sanitized failure reasons, remaining backoff time, and `mcp({ action: "connect" })` bypass guidance in `server_backoff` responses.
- Reject pending `UnixSocketClientTransport.start()` promises promptly when `close()` is called before connecting, and cancel the underlying `ConnectionLifecycle.reconnect()` attempt when its sole caller aborts.

- Unblock dynamic and templated `read-resource` URIs (including URIs from `resourceTemplates` and `resource_link` blocks) without requiring static catalog pre-registration, while keeping `exposeResources`, disabled-server, approval, hook, OAuth, session-recovery, and media/output-guard boundaries intact; stop letting `includeTools` / `excludeTools` hide or block resources (use `exposeResources: false` to disable a server's resources).
- Discover and cache MCP resource templates (`resources/templates/list`), expose `resourceTemplates` alongside static resources in `mcp({ action: "resources" })` with live reflection on connected servers, and exclude `ui://` MCP App bundles from model-facing resource listings without affecting MCP App UI loading.
- Expose MCP prompts to agents via `mcp({ action: "prompts", server? })` and `mcp({ action: "get-prompt", server, prompt, args? })` with native Pi content blocks (including vision-safe `ImageContent`) and output-guard protection.
- Fix double `mcp__mcp__` prompt command naming under `toolPrefix: "mcp"`, preserve vision-safe embedded images as native `ImageContent` in prompt slash commands, wrap `getPrompt` in session and OAuth auto-auth recovery, and wire MCP `completion/complete` into slash-command `getArgumentCompletions` with request cancellation.

- Consumed extension-registered MCP servers from `pi.getMcpServers()` and reacted to `mcp_servers_change` events to add, update, and remove registered servers dynamically without tearing down unrelated config servers.
- Loaded global native Pi `<agentDir>/mcp.json` read-only alongside project `.pi/mcp.json` (skipping both when `builtin:mcp` or an inline `createMcpExtension()` coexists), preserved `description` on server definitions, enforced `oauth.clientRegistration: "cimd"` without silent DCR fallback, supported mixed hidden-wildcard + exact-visible `toolExposure` rules, and registered a fallback `pi.registerToolRenderer` for MCP tools in resumed sessions before servers connect.
- Coordinated with Pi's `working_session_save` event for managed restarts (`/restart`, `restartWhenStale`) by deferring tool-surface mutations while a save hold is active and reporting in-flight requests, active scripts, and pending OAuth flows as blockers.
- Walked up from `cwd` to the nearest project or Git root when discovering project MCP configs, reconciled working-directory changes (`change_dir`) differentially per server without tearing down unaffected global connections, approvals, UI sessions, or frozen direct tools, synced `cwd` in `/mcp` and `/mcp-auth` slash commands, cleaned up stale project prompt commands, and wrote `directTools` pins exclusively to `.pi/fitch-mcp-adapter/mcp.json` (or `<agentDir>/fitch-mcp-adapter/mcp.json`) so shared `.mcp.json` is never mutated.

- Eliminated event-loop-blocking synchronous subprocess calls during startup, `!command` secret resolution, `npx` cache lookup, and Linux `keyctl` keyring recovery.
- Persisted and reused MCP SDK 2.4.0 `PriorDiscovery` verdicts across HTTP reconnects and sessions (with automatic stale-prior fallback and freshness limits) to avoid redundant `server/discover` round trips.
- Enabled 250 ms `listChanged` notification debouncing on tools, resources, and prompts, and added clean `autoOpenedSubscription.closed` handling with bounded recovery on unexpected remote stream drops.
- Ran uncached `directTools` bootstrap concurrently with eager and keep-alive startup servers, hardened `npx` resolution for absolute paths (`bunx`/`pnpx` left untouched) and `SIGTERM`→`SIGKILL` cleanup escalation, and logged non-abort `resources/list` failures at debug level.

<!-- npm-release:unreleased:end -->

- fix(lifecycle): stop needs-auth reconnect storms, retain stdio stderr, and surface failure diagnostics (MCP-206) (#292) ([dfc3af8](https://github.com/fitchmultz/pi-mcp-adapter/commit/dfc3af83149af32fe49c6377c5f12dd96e55f736))

### What's Changed

- fix(lifecycle): stop needs-auth reconnect storms, retain stdio stderr, and surface failure diagnostics (MCP-206) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/292
- fix(runtime): decouple timeouts from auth/recovery and stream MCP progress updates (MCP-205) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/294
- fix(oauth): eliminate avoidable OAuth reauthentication and lock contention (MCP-204) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/295
- feat(resources,prompts): dynamic read-resource, resource templates, gateway prompts, multimodal prompts, and autocomplete (MCP-210) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/298
- perf: eliminate cold-start stalls with async secrets/npx, PriorDiscovery, and list_changed debounce (MCP-213) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/301
- feat(host): achieve Pi 1.6.1+ host parity (MCP-212) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/296

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.62...v8.0.63

## 8.0.62 - 2026-11-26

<!-- npm-release:unreleased:start -->

- Harden MCP Apps `openLink` to allow only `http:`, `https:`, and `mailto:` URLs on both the local proxy server and the browser host page.
- Default headless and non-UI sessions (such as subagents and `pi -p`) to data-only execution when `uiViewer` is `"auto"` or unset, while preserving explicit `"browser"` and `"glimpse"` overrides.
- Scope Glimpse viewer windows per UI session handle instead of a process-wide singleton, and probe global Glimpse installations asynchronously without permanently caching lookup failures.
- Preserve pending `ui/update-model-context` updates across UI close until the next user prompt, expose active open UI session messages in `mcp({ action: "ui-messages" })`, surface AppBridge/iframe load errors back to the host and agent, keep background tabs alive while their SSE stream stays connected, and cache host bundle reads/digests.

<!-- npm-release:unreleased:end -->

- fix(ui): harden openLink, default headless runs to no-UI, and fix MCP Apps lifecycle (MCP-207) (#291) ([5cd66c9](https://github.com/fitchmultz/pi-mcp-adapter/commit/5cd66c9102dfdc61f341dfea0887634636262fc3))

### What's Changed

- fix(ui): harden openLink, default headless runs to no-UI, and fix MCP Apps lifecycle (MCP-207) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/291

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.61...v8.0.62

## 8.0.61 - 2026-11-26

<!-- npm-release:unreleased:start -->

- Return raw unescaped text from `read-result` when a JSON Pointer selects a string (such as `/content/0/text`), and serialize non-string JSON selections compactly to save tokens and page space.
- Traverse parseable JSON inside MCP text blocks (`content[*].text` / `contents[*].text`) transparently when an outer-envelope JSON Pointer misses, and include nearest-valid-parent paths and available keys or array bounds in pointer-miss errors.
- Eliminate double-spilling oversized MCP tool and resource responses into both `mcp-result-*.txt` and `output-*.txt`, retaining one canonical private artifact with a single non-conflicting readback notice.
- Render `image/*` resource blobs as native Pi `ImageContent`, decode UTF-8 text/JSON/XML blobs inline through the normal output budget with binary fallback on invalid UTF-8, preserve safe file extensions from MIME types or resource URIs for saved binary blobs, and include `title`, `description`, `mimeType`, and `size` metadata on `resource_link` blocks.

<!-- npm-release:unreleased:end -->

- feat(output): overhaul read-result traversal and native media/blob rendering (MCP-209) (#293) ([5422760](https://github.com/fitchmultz/pi-mcp-adapter/commit/54227609f53a4119a74a7b8ebf6ec1b2c4527dfc))

### What's Changed

- feat(output): overhaul read-result traversal and native media/blob rendering (MCP-209) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/293

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.60...v8.0.61

## 8.0.60 - 2026-11-26

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(config): skip .pi/mcp.json when builtin:mcp is active and derive native Pi types (MCP-203) (#290) ([1000067](https://github.com/fitchmultz/pi-mcp-adapter/commit/1000067bf0a9f67be75bbeb839f740253c2a2706))

### What's Changed

- fix(config): skip .pi/mcp.json when builtin:mcp is active and derive native Pi types (MCP-203) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/290

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.59...v8.0.60

## 8.0.59 - 2026-11-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(config): read and translate trusted project .pi/mcp.json (MCP-203) (#289) ([a08d17c](https://github.com/fitchmultz/pi-mcp-adapter/commit/a08d17c1924e6677804db89c00ef5ed64ff50a42))

### What's Changed

- feat(config): read and translate trusted project .pi/mcp.json (MCP-203) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/289

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.58...v8.0.59

## 8.0.58 - 2026-11-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: clarify codemode MCP text contract, error server_backoff, and gate schema hints (#288) ([5cc4604](https://github.com/fitchmultz/pi-mcp-adapter/commit/5cc4604fa98c66b5c748c29c8e8184f09d994161))

### What's Changed

- fix: clarify codemode MCP text contract, error server_backoff, and gate schema hints by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/288

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.57...v8.0.58

## 8.0.57 - 2026-11-25

<!-- npm-release:unreleased:start -->

- Raise the Pi support floor to `1.6.1`. Use Pi's fuzzy matcher for `/mcp` and add `/mcp-auth` completions for enabled OAuth-capable servers, with host names where available.

<!-- npm-release:unreleased:end -->

- chore: enforce 2-day npm min-release-age cooldown (#286) ([8a7d863](https://github.com/fitchmultz/pi-mcp-adapter/commit/8a7d863128d3218ae6f1dc319b09744c584d30f6))

### What's Changed

- chore: enforce 2-day npm min-release-age cooldown by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/286
- Raise the Pi floor to 1.6.1 and use native MCP completions by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/287

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.56...v8.0.57

## 8.0.56 - 2026-11-24

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs(agents): remove stale live-runtime activation hold from AGENTS.md (#284) ([30a36da](https://github.com/fitchmultz/pi-mcp-adapter/commit/30a36daf9ad0408aba56cfef275ac43da9fb21e6))

### What's Changed

- docs(agents): remove stale live-runtime activation hold from AGENTS.md by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/284
- fix: log freezeDirectTools activation at debug level to prevent TUI stdout leak by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/285

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.55...v8.0.56

## 8.0.55 - 2026-11-24

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: preserve frozen direct MCP tools across same-config cwd restarts (MCP-202) (#283) ([24b5464](https://github.com/fitchmultz/pi-mcp-adapter/commit/24b546435512cbcaa0e0a8a95d1394b12bef5254))

### What's Changed

- fix: preserve frozen direct MCP tools across same-config cwd restarts (MCP-202) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/283

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.54...v8.0.55

## 8.0.54 - 2026-11-23

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: raise Pi support floor to 1.6.0 (PEA-222) (#278) ([829600f](https://github.com/fitchmultz/pi-mcp-adapter/commit/829600f4c0bca5f850195a234e1033ec18c91bb4))

### What's Changed

- chore: bump Pi floor to 1.6.0 and simplify render types (PEA-222) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/278
- ci: refresh the shared automation pin to 1f78bd6 (PEA-225) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/279
- ci: pin shared automation to 788061a and pass RELEASE_APP_PRIVATE_KEY by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/281
- test(runtime): wait for startup catalog list before holding refresh (MCP-201) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/280
- fix(ui): disable MCP UI completely when uiViewer is none by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/282

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.53...v8.0.54

## 8.0.53 - 2026-11-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(output): suppress untruncated saved-result footer and add readAll (PEA-221) (#277) ([f00a138](https://github.com/fitchmultz/pi-mcp-adapter/commit/f00a1387169f2df15bc0667e24077e61dd3bab94))

### What's Changed

- feat(output): suppress untruncated saved-result footer and add readAll (PEA-221) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/277

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.52...v8.0.53

## 8.0.52 - 2026-11-19

<!-- npm-release:unreleased:start -->

- Add global and per-server `uiViewer` (`"auto"`, `"browser"`, `"glimpse"`, `"none"`) and `uiToolConsent` (`"once-per-server"`, `"always"`, `"never"`) configuration options so MCP App UI auto-opening and UI tool-call consent prompts can be customized per server without affecting other servers.

<!-- npm-release:unreleased:end -->

- feat: add global and per-server uiViewer and uiToolConsent settings (DOT-230) (#276) ([6b03d55](https://github.com/fitchmultz/pi-mcp-adapter/commit/6b03d55cd1312ae03e6797b59dc579de9c34deb9))

### What's Changed

- feat: add global and per-server uiViewer and uiToolConsent config (DOT-230) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/276

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.51...v8.0.52

## 8.0.51 - 2026-11-18

<!-- npm-release:unreleased:start -->

- Stdio MCP bridges can discover tools and reuse cached metadata when their override has a blank URL or replaces a shared HTTP endpoint (DOT-221).

<!-- npm-release:unreleased:end -->

- fix: accept readonly TUI render rows from upcoming Pi (PIF-212) (1/1) (#274) ([0820b1d](https://github.com/fitchmultz/pi-mcp-adapter/commit/0820b1d4fcac2d5c4f17a2e8319d47accaef8d04))

### What's Changed

- fix: accept readonly TUI render rows from upcoming Pi (PIF-212) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/274
- Fix stdio MCP discovery when an override clears the URL (DOT-221) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/275

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.50...v8.0.51

## 8.0.50 - 2026-11-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: expose retained MCP results to codemode (PEA-219, PEA-218) (1/1) (#272) ([cf37ed4](https://github.com/fitchmultz/pi-mcp-adapter/commit/cf37ed4e0f082037ed7d2a6099a5f9236e79327a))

### What's Changed

- fix: expose retained MCP results to codemode (PEA-219, PEA-218) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/272

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.49...v8.0.50

## 8.0.49 - 2026-11-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: distinguish MCP app chat from background activity (PEA-217) (1/1) (#273) ([db9d1ea](https://github.com/fitchmultz/pi-mcp-adapter/commit/db9d1ea8f26c78957f7847466c65268cb236f203))

### What's Changed

- fix: distinguish MCP app chat from background activity (PEA-217) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/273

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.48...v8.0.49

## 8.0.48 - 2026-11-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat: export public ./runtime subpath for standalone manager and OAuth callers (1/3) (#271) ([33a9604](https://github.com/fitchmultz/pi-mcp-adapter/commit/33a9604c6469e82436d3515fdcf3dde3d32a190e))

### What's Changed

- feat: export public ./runtime subpath for standalone manager and OAuth callers (1/3) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/271

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.47...v8.0.48

## 8.0.47 - 2026-11-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: adopt oxlint 1.94.0, tsrs 7.1.0-beta.tsrs2, and oxfmt 0.79.0 (#270) ([bb84d8d](https://github.com/fitchmultz/pi-mcp-adapter/commit/bb84d8d68744522f68b9b2c68d56936ded39bb63))

### What's Changed

- chore: adopt oxlint 1.94.0, tsrs 7.1.0-beta.tsrs2, and oxfmt 0.79.0 by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/270

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.46...v8.0.47

## 8.0.46 - 2026-11-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: use native tui/schema primitives, deduplicate checks, and cache CI fork builds (#269) ([267ec9b](https://github.com/fitchmultz/pi-mcp-adapter/commit/267ec9b062c22231c734f88bc33cdc36bcf41441))

### What's Changed

- chore: use native tui/schema primitives, deduplicate checks, and cache CI fork builds by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/269

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.45...v8.0.46

## 8.0.45 - 2026-11-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- ci: release through direct signed version commits (PEA-211) (#267) ([18fc584](https://github.com/fitchmultz/pi-mcp-adapter/commit/18fc5849b18c6932c6d6ce0a94c26a0e62661640))

### What's Changed

- ci: release through direct signed version commits (PEA-211) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/267
- Omit temperature for GPT-6.2 Astra, GPT-6.2 Sol and GPT-6.1 Sol in MCP sampling (DOT-214) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/268

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.44...v8.0.45

## 8.0.44 - 2026-11-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- test: isolate Vitest and test extension contexts from user ~/.pi/agent (#264) ([e392d9f](https://github.com/fitchmultz/pi-mcp-adapter/commit/e392d9fd632a9f458129a5b693db89877436d5a8))

### What's Changed

- test: isolate Vitest and test extension contexts from user ~/.pi/agent by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/264
- Use Pi-provided helpers instead of local copies by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/265

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.43...v8.0.44

## 8.0.43 - 2026-11-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Raise the Pi floor to 1.5.2 and use native wrapTextWithAnsi and crypto.hash (#262) ([282cc19](https://github.com/fitchmultz/pi-mcp-adapter/commit/282cc194a41e134acda95e91fc4060237c662f22))

### What's Changed

- Raise the Pi floor to 1.5.2 and use native wrapTextWithAnsi and crypto.hash by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/262

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.42...v8.0.43

## 8.0.42 - 2026-11-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs: limit OAuth storage guidance to macOS and Linux (#260) ([3ea9a54](https://github.com/fitchmultz/pi-mcp-adapter/commit/3ea9a540f3a02535ba33f9c8f9005b597150fbd8))

### What's Changed

- docs: limit OAuth storage guidance to macOS and Linux by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/260

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.41...v8.0.42

## 8.0.41 - 2026-11-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: require patched Node security releases (#258) ([de6ea92](https://github.com/fitchmultz/pi-mcp-adapter/commit/de6ea9208d0726a50ae56268fc3ae5a93ce5f0a6))

### What's Changed

- fix: require patched Node security releases by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/258

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.40...v8.0.41

## 8.0.40 - 2026-11-12

<!-- npm-release:unreleased:start -->

- Resolve prompt arguments from live discovery on the first call, rather than an outdated cached argument list.
- Keep callback failures handled when a callback cancels its own request before returning.
- Keep session health checks and completed server discovery when an agent turn is cancelled during startup.
- Refuse to replace a project configuration created after the setup screen offered to scaffold it.
- Finish pending stdio writes when their native transport closes, so an exited server cannot leave shutdown waiting for a drain event that will never arrive.
- Keep only the current UI listener and viewer when multiple tools open apps at the same time.
- Retain tool, resource, and prompt updates received while a server is still finishing initial discovery.
- Wait for app initialization before forwarding ordered UI updates, while keeping slow-loading apps alive with heartbeats.
- Preserve independent config edits across adapter processes, CLI setup, and the standalone example installers.
- Keep onboarding hints and setup completion from overwriting each other across processes.
- Share overlapping OAuth starts and callback completion, and finish cancellation cleanup before logout or shutdown can leave credentials behind.
- Finish panel saves once, keeping repeated save or cancel keys from closing the panel before live refresh completes.
- Read credential-store diagnostics independently of panel status reads.
- Deliver completed UI messages once when multiple callers retrieve them at the same time.
- Reopen reused UI streams with the current call's arguments before its replayed result, without duplicating the input notification.

<!-- npm-release:unreleased:end -->

- Resolve prompt arguments after live discovery (1/1) (#242) ([57e0e29](https://github.com/fitchmultz/pi-mcp-adapter/commit/57e0e297c670381f755999d4ab0d6b80d24efa79))

### What's Changed

- Resolve prompt arguments after live discovery (1/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/242
- Handle callback rejection when cancellation happens first (2/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/243
- Keep server lifecycle running after startup cancellation (3/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/245
- Preserve project configuration created during setup (4/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/246
- Keep UI and transport work bound to their owning lifetimes (5/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/247
- Retain catalog updates received during connection startup (6/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/248
- Deliver UI updates after app initialization without delaying heartbeats (7/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/249
- Protect configuration updates across processes and installers (8/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/250
- Preserve independent onboarding updates across processes (9/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/251
- Coordinate OAuth starts, completion, and logout (10/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/252
- Finish panel saves once before accepting more input (11/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/253
- Read panel credential diagnostics without a status-read prerequisite (12/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/254
- Deliver completed UI messages once across concurrent reads (13/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/255
- Restore current tool input when reopening a reused UI stream (14/14) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/256

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.39...v8.0.40

## 8.0.39 - 2026-11-12

<!-- npm-release:unreleased:start -->

- Isolate stored OAuth credentials by configured server name and exact URL, including migration, field clears, and logout.

<!-- npm-release:unreleased:end -->

- fix(lifetime): bind dialogs and health checks to the runtime owner signal (#231) ([4b2397b](https://github.com/fitchmultz/pi-mcp-adapter/commit/4b2397b0da818884448a18cbecee842b9368ff4a))

### What's Changed

- fix(lifetime): bind dialogs and health checks to the runtime owner signal (1/9) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/231
- fix(connections): release claimed clients on pre-connect failure and write down ownership rules (2/9) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/232
- fix(connections): key in-flight accounting by connection, not server name (3/9) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/234
- fix(oauth): release failed-start callback reservations and require an owned runtime (4/9) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/235
- docs(outputs): make saved-file retention caller-owned (5/9) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/236
- fix(lifetime): share UI liveness timings and unref background timers (6/9) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/237
- fix(host): order persistence before teardown and release session resources (7/9) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/238
- fix(auth): scope stored credentials to server name and exact URL (8/9) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/239
- fix(storage): serialize credential and cache transactions across processes (9/9) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/240

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.38...v8.0.39

## 8.0.38 - 2026-11-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Wake the version workflow only for release events (#220) ([f9a8b2e](https://github.com/fitchmultz/pi-mcp-adapter/commit/f9a8b2e0ebff5386bf835c10a202c8463ea6554f))

### What's Changed

- Wake the version workflow only for release events by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/220
- ci: align shared automation pins and wire release supersession inputs by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/221
- refactor(status): one derived server stage for every status surface (1/7) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/222
- refactor(host): explicit adapter session phase (2/7) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/223
- refactor(oauth): one record per pending flow and callback state (3/7) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/225
- refactor(request): name the attempt state of a connection and a tool send (4/7) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/226
- refactor(ui): name the UI session lifecycle on both sides (5/7) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/227
- refactor(panel): name tool exposure and the panel's input mode (6/7) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/228
- refactor: keep the reason a background latch stopped (7/7) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/229

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.37...v8.0.38

## 8.0.37 - 2026-11-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- test: give the copied-directive checks 30 seconds (#218) ([6c89a16](https://github.com/fitchmultz/pi-mcp-adapter/commit/6c89a16e8b90a81393d1008990c111fd3e7a76fe))

### What's Changed

- test: give the copied-directive checks 30 seconds by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/218

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.36...v8.0.37

## 8.0.36 - 2026-11-10

<!-- npm-release:unreleased:start -->

- Limit the call arguments of a collapsed `mcp` gateway or typed MCP tool card to their first three terminal-wrapped rows, an ellipsis and Pi's `app.tools.expand` hint; arguments that fit in five rows show whole, and an expanded card and Pi's HTML export show them as before.

<!-- npm-release:unreleased:end -->

- Collapse long MCP call arguments until the card is expanded (#216) ([1b19f13](https://github.com/fitchmultz/pi-mcp-adapter/commit/1b19f134b42947edfd1f1ca85866c69591d639cf))

### What's Changed

- Collapse long MCP call arguments until the card is expanded by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/216

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.35...v8.0.36

## 8.0.35 - 2026-11-08

<!-- npm-release:unreleased:start -->

- Remove `mcp_script`, its worker, the bundled `mcp-scripting` skill, the `scriptMode` setting, and the `defaultScriptTimeoutMs` factory option; Pi's `codemode` covers multi-call work by calling deferred typed tools and `mcp` gateway actions directly.

<!-- npm-release:unreleased:end -->

- Remove mcp_script in favor of Pi's codemode (2/2) (#214) ([7515606](https://github.com/fitchmultz/pi-mcp-adapter/commit/75156061bd28b1df018baee5f31691245d352b58))

### What's Changed

- Remove mcp_script in favor of Pi's codemode (2/2) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/214

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.34...v8.0.35

## 8.0.34 - 2026-11-08

<!-- npm-release:unreleased:start -->

- Register unpinned catalog tools and `mcp_script` with Pi's native `deferred` exposure, keep the `mcp` gateway active whenever it is registered, withdraw dropped catalog tools and config-disabled gateways with `hidden` exposure, and remove `mcp_search` together with the adapter-owned `mcp-tool-selection` session entries; Pi's `tool_search`, which the adapter activates when it registers deferred tools, loads typed tools and Pi's transcript restores them.

<!-- npm-release:unreleased:end -->

- Defer the MCP catalog to native tool_search and drop mcp_search (1/2) (#212) ([4b7e729](https://github.com/fitchmultz/pi-mcp-adapter/commit/4b7e729d6e9705fd07a4db815f62e6e311fc8efa))

### What's Changed

- Defer the MCP catalog to native tool_search and drop mcp_search (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/212

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.33...v8.0.34

## 8.0.33 - 2026-11-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Use configured deadlines in post-expiry auth tests (#210) ([2e9829b](https://github.com/fitchmultz/pi-mcp-adapter/commit/2e9829bb0b3686a7b865fda4af2c1a360f1155bc))

### What's Changed

- Use configured deadlines in post-expiry auth tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/210

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.32...v8.0.33

## 8.0.32 - 2026-11-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Apply strict quality v5.2 and remove grandfathered failures (#208) ([9dd479f](https://github.com/fitchmultz/pi-mcp-adapter/commit/9dd479ff87c1fa8245533d1d58b7d93e1076ab39))

### What's Changed

- Apply strict quality v5.2 and remove grandfathered failures by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/208

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.31...v8.0.32

## 8.0.31 - 2026-11-05

<!-- npm-release:unreleased:start -->

- Fix `/mcp` and `/mcp-auth` loading in Pi-managed installs without local host dependencies.

<!-- npm-release:unreleased:end -->

- Fix MCP command loading without physical host peers (#206) ([c354396](https://github.com/fitchmultz/pi-mcp-adapter/commit/c354396a5a4a552cf415fb5b62d129ba822e359b))

### What's Changed

- Fix MCP command loading without physical host peers by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/206

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.30...v8.0.31

## 8.0.30 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce repository-wide strict quality acceptance (#204) ([4d53262](https://github.com/fitchmultz/pi-mcp-adapter/commit/4d532625e5c43b5b8eb4e5e544ccd0fb65b28490))

### What's Changed

- Enforce repository-wide strict quality acceptance by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/204

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.29...v8.0.30

## 8.0.29 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce canonical plain-result reader ownership (#202) ([581fa0c](https://github.com/fitchmultz/pi-mcp-adapter/commit/581fa0cb0b6ad9e2fa61d2dff9d51991e2b4e8d6))

### What's Changed

- Enforce canonical plain-result reader ownership by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/202

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.28...v8.0.29

## 8.0.28 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce OAuth and elicitation runtime ownership (#200) ([cf77a19](https://github.com/fitchmultz/pi-mcp-adapter/commit/cf77a19abee0bdb1ac39ba19720f6bdbf3a5cca6))

### What's Changed

- Enforce OAuth and elicitation runtime ownership by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/200

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.27...v8.0.28

## 8.0.27 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce configuration runtime checks (#198) ([45bf5a7](https://github.com/fitchmultz/pi-mcp-adapter/commit/45bf5a773e9bfe5a60191551b0c62e4819ad9244))

### What's Changed

- Enforce configuration runtime checks by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/198

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.26...v8.0.27

## 8.0.26 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce native credential boundary checks (#196) ([f9181ff](https://github.com/fitchmultz/pi-mcp-adapter/commit/f9181ffda568266f2c6a8fd08f293f5ee5e5d8d1))

### What's Changed

- Enforce native credential boundary checks by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/196

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.25...v8.0.26

## 8.0.25 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Strictly check native initialization contracts (#192) ([d2893f7](https://github.com/fitchmultz/pi-mcp-adapter/commit/d2893f772a37f3e000f0cd3da74aac65fd1ee819))

### What's Changed

- Strictly check native initialization contracts by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/192

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.24...v8.0.25

## 8.0.24 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Strictly validate retained release qualification inputs (#191) ([9df1a79](https://github.com/fitchmultz/pi-mcp-adapter/commit/9df1a79d487d49d17d5629108d1e560f9fb4edf1))

### What's Changed

- Strictly validate retained release qualification inputs by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/191

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.23...v8.0.24

## 8.0.23 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Strictly check native manager lifecycle boundaries (#190) ([c825646](https://github.com/fitchmultz/pi-mcp-adapter/commit/c8256469d5af07f4f8de937347179a60e28d32da))

### What's Changed

- Strictly check native manager lifecycle boundaries by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/190

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.22...v8.0.23

## 8.0.22 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Type and enforce search ranking contracts (#188) ([93f23b7](https://github.com/fitchmultz/pi-mcp-adapter/commit/93f23b7c3b06628cfc73c1cae871095d99ef092c))

### What's Changed

- Type and enforce search ranking contracts by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/188

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.21...v8.0.22

## 8.0.21 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Type-check native SDK and CLI contract scenarios (#186) ([ce0cf27](https://github.com/fitchmultz/pi-mcp-adapter/commit/ce0cf27b61ae8702a0e54c626c54b092990d0113))

### What's Changed

- Type-check native SDK and CLI contract scenarios by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/186

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.20...v8.0.21

## 8.0.20 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Validate and strictly check packed-consumer tooling (#183) ([2b41738](https://github.com/fitchmultz/pi-mcp-adapter/commit/2b41738faa18de2f24c3f1bacbeb9fcb78b78d83))

### What's Changed

- Validate and strictly check packed-consumer tooling by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/183

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.19...v8.0.20

## 8.0.19 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce strict lint on core runtime helpers (#182) ([8a493af](https://github.com/fitchmultz/pi-mcp-adapter/commit/8a493af642c0c0d001182a314c9b3b1ee6b47e54))

### What's Changed

- Enforce strict lint on core runtime helpers by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/182

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.18...v8.0.19

## 8.0.18 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce strict checks for MCP output handling (#180) ([5335c2c](https://github.com/fitchmultz/pi-mcp-adapter/commit/5335c2c1172bca5824483d908f972db872a4d944))

### What's Changed

- Enforce strict checks for MCP output handling by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/180

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.17...v8.0.18

## 8.0.17 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Validate and strictly check credential record reads (#178) ([91eef0c](https://github.com/fitchmultz/pi-mcp-adapter/commit/91eef0c778777592fca4b2faacdac65495ee4bbf))

### What's Changed

- Validate and strictly check credential record reads by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/178

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.16...v8.0.17

## 8.0.16 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce strict checks for Node OAuth suites (#176) ([b6cd92d](https://github.com/fitchmultz/pi-mcp-adapter/commit/b6cd92d380ff1c4be01b212cb5d30ad516b1e1fd))

### What's Changed

- Enforce strict lint on Node OAuth suites by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/176

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.15...v8.0.16

## 8.0.15 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Update Vitest and native keyring dependencies (#174) ([19ff2ff](https://github.com/fitchmultz/pi-mcp-adapter/commit/19ff2fff97a919b4447bb8599a121dc17243b6f7))

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.14...v8.0.15

## 8.0.14 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

### What's Changed

- Enforce strict lint on native elicitation tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/169
- Enforce strict lint on native credential storage by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/172
- Enforce strict lint on credential payload storage by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/173

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.13...v8.0.14

## 8.0.13 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce strict lint on MCP sampling bridge (#166) ([bb87eb1](https://github.com/fitchmultz/pi-mcp-adapter/commit/bb87eb14405d9231fb404dc8c50743b3c3757620))
- Enforce strict lint on native manager configuration tests (#168) ([998be45](https://github.com/fitchmultz/pi-mcp-adapter/commit/998be4523d16239614f4c0f0ca55006660488c23))

### What's Changed

- Enforce strict lint on MCP sampling bridge by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/166
- Enforce strict lint on native manager configuration tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/168

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.12...v8.0.13

## 8.0.12 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

### What's Changed

- Enforce strict lint on HTTP callback lifetimes by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/163
- Enforce strict lint on native command panels by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/165

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.11...v8.0.12

## 8.0.11 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

### What's Changed

- Enforce strict lint on native lazy startup tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/160

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.10...v8.0.11

## 8.0.10 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce strict lint on CIMD authorization tests (#159) ([76135d9](https://github.com/fitchmultz/pi-mcp-adapter/commit/76135d9ab8d650bd000b18efcff97b4cd0420574))
- Update MCP SDK and Apps dependencies (#157) ([9a42979](https://github.com/fitchmultz/pi-mcp-adapter/commit/9a429791952b7772c602ced7b063a87a2f7401a8))
- Enforce strict lint on OAuth grant tests (#156) ([639c94f](https://github.com/fitchmultz/pi-mcp-adapter/commit/639c94f48d1c62c070c23e1c8a5db47f1deb3b67))

### What's Changed

- Enforce strict lint on OAuth grant tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/156
- Update MCP SDK and Apps dependencies by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/157
- Enforce strict lint on CIMD authorization tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/159

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.9...v8.0.10

## 8.0.9 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce strict lint on OAuth recovery tests (#155) ([d752c5a](https://github.com/fitchmultz/pi-mcp-adapter/commit/d752c5a0f067f7d6fb0694bd2de3b0ca70baf6c8))

### What's Changed

- Enforce strict lint on OAuth recovery tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/155
- Recheck unreported Cursor reviews in automatic releases by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/154

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.8...v8.0.9

## 8.0.8 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enforce strict lint on real SDK HTTP tests (#150) ([293994b](https://github.com/fitchmultz/pi-mcp-adapter/commit/293994b1860a9621d06a3da64b1f02a34bf92998))

### What's Changed

- Enforce strict lint on real SDK HTTP tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/150
- Enforce strict lint on native lifecycle tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/151

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.7...v8.0.8

## 8.0.7 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Adopt strict quality toolchain and formatting (1/2) (#124) ([d88b71a](https://github.com/fitchmultz/pi-mcp-adapter/commit/d88b71a70b48ec2f44563a79489abddca6af6adf))

### What's Changed

- Adopt strict quality toolchain and formatting (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/124
- Enforce strict lint for conformance tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/125
- Enforce strict lint for prompt tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/126
- Enforce strict lint for runtime integration tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/127
- Enforce strict lint for auto-auth tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/128
- Enforce strict lint for discovery and result tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/130
- perf: parallelize independent awaits in hot paths by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/129
- Enforce strict lint for state and callback tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/131
- Enforce strict lint for output storage tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/132
- Enforce strict lint on packaging tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/133
- Enforce strict lint on transport tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/134
- Enforce strict lint on instruction tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/135
- Enforce strict lint on lazy startup tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/137
- Check source directives during quality migration by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/136
- Enforce strict lint on metadata cache tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/138
- Enforce strict lint on resource discovery tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/139
- Adopt the strict quality engineering standard by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/140
- Enforce strict lint on UI host tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/141
- Authenticate official host qualification requests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/143
- Enforce strict lint on panel tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/142
- Verify strict policy and compiler coverage by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/144
- Enforce strict lint on callback lifecycle tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/145
- Enforce strict lint on credential storage tests by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/146
- Qualify startup cancellation through native HTTP transports by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/147
- Enforce operation-bound exceptions for protocol tracing by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/148

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.6...v8.0.7

## 8.0.6 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Raise the Pi floor to 1.5.0 (#122) ([fc9bed1](https://github.com/fitchmultz/pi-mcp-adapter/commit/fc9bed1ac87fcfaabeca626115dbe107c0e63ac9))

### What's Changed

- Raise the Pi floor to 1.5.0 by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/122

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.5...v8.0.6

## 8.0.5 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Reconnect all MCP servers concurrently (#120) ([50b4a32](https://github.com/fitchmultz/pi-mcp-adapter/commit/50b4a326471d724f42e2318e97c685c76f418f20))

### What's Changed

- Reconnect all MCP servers concurrently by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/120

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.4...v8.0.5

## 8.0.4 - 2026-11-01

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Use direct Flash for automatic release remediation (#118) ([376688c](https://github.com/fitchmultz/pi-mcp-adapter/commit/376688cf0e8fa50aaaa9883eee08968fc30224f9))

### What's Changed

- Use direct Flash for necessary release remediation by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/118

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.3...v8.0.4

## 8.0.3 - 2026-11-01

<!-- npm-release:unreleased:start -->

### Changed

- Automatically open reviewed patch-version PRs and publish the retained candidate after full CI and package qualification.
- Add a reusable release gate that exercises the retained npm candidate's native SDK, CLI, MCP tools and published types against the selected official and fork host graphs.

### Fixed

- Keep the locked development Pi packages on one current official cohort so a clean install can run the native SDK tests. The Pi 1.0 support floor and optional runtime peers are unchanged.

<!-- npm-release:unreleased:end -->

- Automate qualified npm patch releases (#116) ([d2cdb1a](https://github.com/fitchmultz/pi-mcp-adapter/commit/d2cdb1a900695277281a1fae109a13727a8a1802))

### What's Changed

- Fix clean-install Pi development dependencies by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/114
- Qualify the retained MCP adapter release candidate by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/115
- Automate qualified npm patch releases by @fitchmultz in https://github.com/fitchmultz/pi-mcp-adapter/pull/116

**Full Changelog**: https://github.com/fitchmultz/pi-mcp-adapter/compare/v8.0.2...v8.0.3

## [8.0.2] - 2026-10-31

### Changed

- Link the READMEs to the exact runtime requirements and conformance referee details without pinning release versions in installation guidance.
- Batch metadata-cache writes across connected servers at startup and shutdown, reducing repeated disk work while preserving on-demand updates.
- Reuse search indexes after calls when live tool metadata is unchanged; rebuild them when descriptors change.
- Load the native MCP client SDK on first connection instead of at startup; cached discovery remains available without it.
- Index saved plain-text output once, then read only the requested page's sparse file window. Native UI history appends, including large events, index only the new text without rescanning the prefix. Keep exact UTF-16 totals, Unicode boundaries and private-directory checks; external edits and incomplete UTF-8 fall back to a fresh scan. The bounded in-memory index retains checkpoints, not output text.
- Reuse unchanged metadata-cache snapshots and derived tool descriptors across session tool synchronization. Each session and branch still restores its own selections and validates configuration, trust, and server identity.
- Load Zod and the command, panel, gateway, script and resource modules on first MCP use instead of at extension startup, so sessions that never use MCP skip them. Server initialization modules now load during session start, after cached tools and prompt commands register. Cached tool registration, schemas, commands and first-call behavior are unchanged. Internal types no longer load Zod; the published `./types` entry still exports the same values and types, including the Zod-backed UI stream schemas.
- Update Zod to 4.6.7 in the adapter and interactive visualizer, and rebuild the bundled MCP Apps bridge with it. Zod 4.6.6 rejects arrays, sets and maps over their declared size limit before checking each element ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)).

### Fixed

- Stop browser-host heartbeats when MCP App sessions complete, and tear down the app once on server or user completion.
- Mark `mcp_search` schema alternatives as objects so providers requiring explicit object types accept them.
- Bind cached plain-output page indexes to a SHA-256 digest of the actual file content, verified on every reuse, so a same-size in-place rewrite inside one filesystem timestamp grain can no longer serve stale checkpoints or UTF-16 totals. Verified native appends keep advancing the digest, preserving warm paging after appends; warm reads now cost one raw verification pass plus the sparse page window instead of the window alone.
- Stream large `mcp_script` output to its spill file while the script runs instead of holding every emitted value in the Pi process, and pause the script worker while the host catches up. Previously, large finite output could exhaust the host heap and abort Pi. The returned preview, saved file, ordering and images are unchanged. Pi processes already running when the adapter updates keep returning `mcp_script` output; one that ran `mcp_script` before the update keeps the earlier in-memory handling until it restarts.
- Prune recognized expired and future-dated metadata entries during cache saves while preserving configured servers, explicitly supplied entries, and unknown records. Keep fresh disk merges and atomic cache replacement.

## [8.0.1] - 2026-10-13

### Changed

- Rewrite the README around installation and everyday use, add a discovery/call-flow diagram, and move detailed configuration, migration, and maintainer guidance into linked docs.
- Refresh the MCP client, core, and server SDKs together to 2.3.1 in the adapter and interactive visualizer, and update smol-toml to 1.9.1. Keep native authentication, request lifetime, cancellation, streaming results and package discovery contracts.
- Calibrate the macOS large-history test timeout for its 10,000 real disk flushes, without reducing the workload or changing persistence assertions.

## [8.0.0] - 2026-10-01

### Changed

- Require Pi 1.0.0 and qualify the exact official SDK/CLI cohort; live installations are not changed.
- Typed MCP tools expose native schemas, complete namespace instructions, annotations, bounded structured output and result-level failures. Human content, private raw capture, output/readback artifacts, cancellation and no-replay ownership remain separate.
- Restore the selection journal backward to the first valid snapshot, preserving legacy/incomplete recovery, pins, restrictions, lazy startup and enable-first permissions. Keep this journal for the official initial SDK-resume gap.
- Save MCP App messages privately on disk. Small retrievals stay inline; large histories stream to existing paged output references. Failed persistence/delivery remains recoverable, with no new retention caps.
- Reject App messages/context updates whose authenticated upload finishes after completion, and refuse incomplete history delivery before draining accepted sessions.
- Report and document the owner-accepted failed-storage boundary: unsaved in-memory App history is lost on reload/process exit; no second recovery store is added. Normal private disk history and failed-delivery recovery remain protected.
- Remove retired fork checkpoint/metadata APIs. Preserve actual transport/OAuth/sampling/elicitation/capture shutdown ownership and move their independent lifetime tests out of the retired checkpoint suite.

## [7.1.1] - 2026-10-01

### Changed

- Update MCP Apps to 2.0.3 in the adapter and interactive visualizer, keeping their dependency graphs aligned.
- Qualify development against official Pi 0.99.2 and the current maintained fork, keeping host peers wildcard and the declared Pi/Node floors unchanged.
- Update development validation to Vitest 5.0.3 and npm 12.2.0.
- Use current public Pi tool activation and request-boundary scheduling APIs, preserving authentication, approval, and checkpoint barriers.

### Fixed

- Keep development TypeBox aligned with the official Pi baseline and block standalone updates that load a second version during source startup.
- Upgrade the split MCP client, core, and server SDKs together to 2.2.0 in the adapter and interactive visualizer. Native discovery now retains changing catalog pages that reuse an opaque cursor instead of silently dropping later tools.
- Bound native catalog walks, including automatic refreshes, to 1,024 pages and reject oversized or nonterminating catalogs without publishing partial results.

## [7.1.0] - 2026-09-27

### Changed

- Keep full MCP gateway/script schemas inactive until selected with `mcp_search({ enable: ["gateway", "script"] })`. Typed discovery still loads matches in one call. Selections persist on the current session branch; configured pins, legacy resource pins, configuration restrictions, and loader-excluded host allowlists retain their behavior.
- `npm run typecheck` now also checks the test suite under the same strict settings as the source.

## [7.0.0] - 2026-09-26

### Breaking changes

- Node.js 24 or later is required. The development baseline is Pi 0.87.1.
- Package `exports` now resolve to the compiled `dist/` modules and declarations. The npm tarball no longer ships TypeScript sources, build scripts, or tsconfig files; standalone Node consumers import the package directly without a TypeScript loader.
- `zod` is a regular dependency only, no longer a required peer.

### Changed

- Update the MCP client and core SDK to 2.1.0, `@napi-rs/keyring` to 2.1.0 (credential-store failures now surface as errors instead of empty reads), `open` to 11.0.4, and `smol-toml` to 1.9.0. Pin all runtime dependencies to exact versions.
- MCP clients report the adapter's package version instead of a stale `4.3.1`.
- Build with TypeScript 7 and test with Vitest 5. OAuth tests, conformance, and fixtures run on Node's native type stripping; `tsx` is removed. `npm test` now also runs the OAuth suite.
- Git installs copy the committed MCP Apps bridge bundle instead of rebuilding it, so they no longer need esbuild. `npm run build:bridge` regenerates it, and a test fails when it drifts.
- The MCP conformance runner is fetched on demand instead of installing a second MCP SDK into every source install.
- CI qualifies official Pi and the maintained fork with the shared Pi compatibility automation, and rejects lockfile URLs outside the public npm registry.

### Fixed

- Prevent project stdio overrides, including OpenCode working-directory and environment changes, from inheriting another config source's environment secrets.
- Refuse MCP setup writes when an existing config cannot be read, preserving the file and showing the error in the setup preview.
- Keep a shared initial MCP connection alive when one caller cancels, so other callers can continue without a false failure backoff.
- Let npm resolve explicit version ranges and tags for MCP server commands instead of launching an arbitrary cached version. Exact versions retain the direct-launch optimization.

## [6.0.0] - 2026-09-22

### Breaking changes

- New gateway calls require an explicit `action` (`status`, `search`, `list`, `describe`, `call`, `connect`, `instructions`, `resources`, `read-resource`, `read-result`, `auth-start`, `auth-complete`, or `ui-messages`) and object arguments. Stored v5 optional-mode calls and JSON-string arguments are normalized only at ingress.
- `mcp_search` discovers and loads full typed tool schemas for the next request, without executing a hit. `directTools` pins the initial active set; other eligible tools remain available for later discovery. Host tool allowlists and `MCP_DIRECT_TOOLS=__none__` remain binding.
- Resources are listed and read explicitly by server and URI, not registered as synthetic functions. The panel shows separate resource counts and only real-tool pin choices. Legacy resource aliases remain gateway/script-callable; old resource pins keep the gateway available even with `disableProxyTool` enabled.
- Script `tools.describe` preserves complete JSON Schema and raw descriptor fields rather than returning `inputTypeScript`. Update consumers to use `inputSchema` and optional `outputSchema`.
- Cold caches no longer trigger connections to every lazy server. Global search reports partial catalog coverage; selected server discovery, configured pins, and eager/keep-alive startup remain intentional connection paths.
- Metadata cache format 2 preserves raw tool/resource descriptors and reads legacy format 1. Downgrading to v5 ignores format 2 and requires rediscovery. Config paths and the OAuth namespace are unchanged from v5; see [migration](docs/migration.md#upgrading-from-v5).

### Added

- Branch-scoped typed-tool selection in native Pi session entries, restored on resume, reload, tree navigation, and working-directory changes. Optional native tool-search hosts use exact namespaced lazy references; official Pi 0.87.0 uses the ordinary loader with the same discover-then-call workflow. Existing pins keep flat names.
- Conditional native asynchronous execution for typed tools when the host and selected model route both support it, excluding configured approval, MCP App UI, and sequential checkpoint flows.
- Gateway `resources`, `read-resource`, and `read-result` actions; script `tools.resources`, `tools.readResource`, and `tools.readResult` methods. Resource access retains exposure, filtering, authentication, and approval policy.
- Model-visible references to retained raw results for structured, media, resource, oversized, and extra-field payloads. Saved-result readback selects JSON Pointers/fields before bounded character paging and never repeats a server call. Artifacts respect the SDK host's `outputDirectory`.

### Changed

- Search uses MiniSearch over tool names, descriptions, and parameter guidance. Discovery and descriptions retain canonical descriptors, including output schemas, annotations, and `_meta`; app-only tools stay hidden from the model and panel.
- Typed, gateway, and script calls share dispatch, authentication, approvals, and call capture. Scripts receive raw MCP results, including error-result data, without rendering unused text artifacts. Tiny plain-text results remain inline.
- Render `structuredContent` alongside content blocks instead of suppressing it when text or images are present. Existing output byte/line limits still bound model-facing text.
- MCP Apps uses 2.0.0 alongside the split MCP SDK 2.0.0 runtime, removing the runtime SDK 1 dependency.
- Panel and command status distinguish real tools, resources, startup pins, and undiscovered catalogs while retaining authentication, reconnect, and error controls.

## [5.0.0] - 2026-09-19

### Changed

- **BREAKING:** Package identity is now `@fitchmultz/pi-mcp-adapter`, with CLI `fitch-mcp-adapter` and repository `fitchmultz/pi-mcp-adapter`.
- **BREAKING:** Adapter-owned config, metadata/onboarding/npx caches and legacy OAuth imports now live under `<Pi agent dir>/fitch-mcp-adapter/`. The project override is `.pi/fitch-mcp-adapter/mcp.json`; default traces use `.pi/fitch-mcp-adapter/traces/`. Shared standard MCP files and explicit config paths/imports remain supported unchanged.
- **BREAKING:** OAuth uses service `fitch-mcp-adapter.oauth` and normal legacy imports use `FITCH_MCP_OAUTH_DIR`. Old adapter-owned defaults and credentials are never imported implicitly; `MCP_OAUTH_DIR` is read only by explicit migration. Other operational `MCP_*` and `PI_MCP_ADAPTER_*` controls remain compatible.
- The private runtime registry and exported status channel use the `fitch-mcp-adapter` prefix (`MCP_STATUS_EVENT` is `fitch-mcp-adapter/status/v1`). Public `mcp`, `mcp_script`, slash commands and wire-stream metadata remain unchanged.
- Default DCR homepage points to the Fitch repository; the public client metadata document is named `Fitch MCP Adapter` at its existing URL. Existing client registrations retain priority.

### Migration

- Replace the previous package entry with `pi install npm:@fitchmultz/pi-mcp-adapter` (or the Fitch Git source). Load only one adapter in a Pi host.
- After installation, before restarting Pi, run `fitch-mcp-adapter migrate --dry-run`, then `fitch-mcp-adapter migrate`. Repeat from each project with a v4 `.pi/mcp.json` override. See [full upgrade instructions](docs/migration.md#upgrading-from-v4).
- Migration copies global owned files, the current project override, and configured HTTP servers' OAuth entries only when destinations are absent. It preserves URL/issuer/client/token data, verifies credential copies, reports existing destinations without merging, prints no plaintext secrets, and leaves old sources untouched. Dry-run never reads the keychain or writes; repeated migration skips existing destinations.
- The copied OAuth grant remains the same provider grant. Sign in again for a separate provider grant. Normal runtime never falls back to the old namespace after logout.

## [4.4.0] - 2026-09-18

### Fixed

- Publish generated TypeScript declarations so installed SDK consumers do not compile adapter implementation files or require its development-only types.
- Update `smol-toml` to 1.8.0 and the locked `hono` dependency to 4.13.8, including fixes for the published malformed-TOML denial of service and Hono parsing/static-generation advisories.
- Return the original input schema from `mcp_script` discovery when its TypeScript shape cannot be represented, so tool parameters and constraints remain available. Representable schemas keep the compact TypeScript description.
- Honor `limit` and `offset` when listing tools after an explicit `mcp({ connect })` request.
- Keep the `mcp` gateway description stable across metadata refreshes and credential changes. Configured server names and usage guidance stay visible; catalog counts and server instructions remain available through tool results without rewriting the prompt prefix. Direct-tool refresh and connection behavior are unchanged.
- Restrict opted-in modern transport retries to explicit read-only or idempotent tool annotations. Unknown write outcomes request provider readback instead of redispatch; confirmed pre-dispatch session/auth recovery remains available.
- Let cancelled MCP tools stop waiting for initialization immediately without cancelling shared startup or other callers. Proxy and script tools keep their existing 30-second initialization timeout.

### Added

- Complete a manual OAuth flow with `auth-complete` after the authenticated browser reaches this Pi session's callback, without copying the authorization code into a tool call. Existing pasted URLs/codes, callback validation, cancellation and expiry remain supported; receiving the callback alone does not exchange tokens.
- Optional `createMcpAdapter({ transformConfig })` to extend a freshly resolved configuration with session context before initialization and tool registration, preserving ambient configuration and project trust boundaries.
- Optional `createMcpAdapter({ defaultScriptTimeoutMs })` to change or disable the host's overall script deadline. Explicit per-script deadlines take precedence; individual service deadlines, cancellation and owner shutdown remain unchanged.
- Optional resolved `McpOperationContext` in the existing `beforeExecute` callback for direct, proxy, script and resource calls. It exposes live annotations and the existing annotation-trust opt-in before the individual service deadline, without changing native before/after events or requiring new configuration. Two-argument callbacks and conservative non-call proxy checkpoints remain supported.
- Optional `createMcpAdapter({ outputDirectory })` for host-managed oversized tool/resource text, raw MCP JSON, and final script output. Unconfigured adapters keep the system temp directory; limits, live results, random file names, and private file permissions are unchanged.
- An awaited `createMcpAdapter({ onToolCall })` callback before dispatch and after raw outcomes, including each script call's resolved arguments and native outer/inner identity. Hosts can checkpoint native Pi history without replaying completed calls.
- Optional `createMcpAdapter({ beforeExecute })` for awaited host checkpoints before direct/proxy execution and each resolved script call. Supplying it selects Pi's native sequential sibling scheduling; Stop, output directories, and default request/script limits remain unchanged.

## [4.3.1] - 2026-09-07

### Fixed

- Settle modern HTTP tool requests after an SSE response body disconnects instead of waiting for the deadline. Retry only the affected request, once with a fresh ID, when `retryOnTransportFailure` is enabled. Preserve the original deadline, cancellation, sibling calls, native resumption, and transport shutdown tracing.

## [4.3.0] - 2026-09-05

### Added

- Native `oauth.crossAppAccess` enterprise OIDC ID-token exchange with separate IdP/MCP identities, lazy token sources, public custom-document and private-key MCP authentication, headless operation and native enterprise capabilities. IdP failures preserve the MCP login; HTTP cancellation follows the connection and individual request without interrupting siblings.
- Native `oauth.privateKeyJwt` client authentication with lazy PEM/JWK environment and command sources, configured or custom-document identities, and browser code/refresh support. Configured client-credentials clients advertise the native OAuth extension. Local signing failures preserve credentials and do not trigger browser consent.
- Native Client ID Metadata Documents (CIMD) with an automatic shared Pi MCP Adapter identity for eligible public browser clients and `oauth.clientMetadataUrl` custom URL / `false` overrides. Configured and usable stored clients keep priority; unsupported servers retain native dynamic registration.

### Fixed

- Reject reuse of a saved shared browser CIMD registration for machine or private-key authentication without erasing that login. Explicit pre-registration and opaque DCR client IDs retain priority.
- Preserve saved CIMD registrations and refresh tokens when only the native loopback callback port changes, including after changing the metadata URL setting. DCR, exact callback and issuer checks remain unchanged.
- Retain newly registered noninteractive public clients as registrations rather than legacy config stubs, so custom CIMD token requests include their actual client ID.

## [4.2.3] - 2026-09-05

### Fixed

- Carry newly required OAuth scopes into the next permitted authorization flow without changing issued token scopes, automatic-auth limits, or native refresh and machine-to-machine behavior.
- Activate implicit OAuth for protected catalogs and first tool calls after public startup, including when valid tokens are already stored.
- Validate callback state and issuer before displaying OAuth errors on both pasted redirects and the HTTP listener.
- Preserve accepted work during manual, automatic, command, and panel auth handoffs while keeping ordinary reconnect/reset behavior.
- Explain missing or unloadable Android/Termux native keyring bindings in OAuth failures and credential status. Persistent OAuth still requires a supported secure store; no plaintext fallback is added.

## [4.2.2] - 2026-09-04

### Fixed

- Save direct-tool selections without copying inherited server connection details or credentials into Pi config.
- Recover expired sessions without interrupting or replaying accepted work on the old connection; concurrent callers share a replacement while keeping their own cancellation and deadlines.

### Changed

- Refresh development dependencies `nanoid` to 3.3.18, `postcss` to 8.5.28, `protobufjs` to 7.6.6, and the root `undici` to 7.29.1. Update checkout/setup-node Actions to v7.0.1/v7.0.0 while keeping Node 22 tests and the Pi 0.84.0 development baseline.

### Known issues

- Pi 0.84.0's development dependency shrinkwrap still installs `undici` 8.9.0, affected by dependency advisories fixed in 8.10.2. This remains unresolved even when npm audit reports zero vulnerabilities. Source installs temporarily include these development dependencies to build, then prune them.

## [4.2.1] - 2026-09-04

### Fixed

- Update transitive dependencies `fast-uri` to 3.1.7 and `qs` to 6.16.0 to address URI normalization and query-string parsing security advisories.

## [4.2.0] - 2026-09-04

### Added

- Native HTTP automatic negotiation for MCP 2026-07-28 using official split SDK 2.0.0, with a per-server `protocolVersion: "legacy"` override. Stdio and Unix sockets keep their legacy default.
- Opt-in `retryOnTransportFailure` makes one fresh modern tool request after a lost pre-response connection or HTTP 5xx without a JSON-RPC error. It is disabled by default because retrying may duplicate side effects. Direct tools, `mcp`, and `mcp_script` share the same policy and absolute call deadline.
- Per-server `oauth.skipIssuerMetadataValidation`, disabled by default, for providers with mismatched authorization-server metadata. Stored issuer bindings and callback issuer/state validation remain enforced.

### Changed

- Let the SDK own negotiation, protocol and parameter headers, schema refresh, multi-round-trip input handling, pagination, and JSON Schema dialect validation. Remove the duplicate HTTP initialization probe and raw endpoint-shape probe. Retain SDK v1 only for MCP Apps.
- Preserve native transport identity during tracing so modern POST-stream cancellation and native stdio probing work correctly.
- Pass OAuth callback `iss` to the SDK and retain implicit OAuth credential-store deferral until a real challenge.
- Render valid primitive structured results, including `null`, without dropping non-empty content or images.

### Compatibility

- SDK 2.0.0 still rejects HTTP 200 discovery errors with a null response ID. Set `protocolVersion: "legacy"` for affected servers; the adapter does not patch native negotiation.
- Ambiguous failures while reading JSON/SSE response bodies are not automatically replayed. Deprecated SSE fallback is limited to unsupported HTTP endpoint responses during connection.

## [4.1.5] - 2026-08-14

### Fixed

- Load MCP status, setup, and authentication panels through the extension's static module graph so Pi can resolve their `@earendil-works/pi-tui` and `@earendil-works/pi-coding-agent` host peers after install-time dev-dependency pruning.

## [4.1.4] - 2026-08-14

### Changed

- Build cleanup is uniformly best-effort, so a locked staging tree cannot turn a successful concurrent race loss into failure or mask the compiler/publish error that matters.
- `scripts/build.mjs` now separates stranded-tree reaping, compilation plus runtime-asset staging, and publication behind named retry/cleanup constants and helpers while preserving the cross-repo build contract.
- `scripts/prepare.mjs` structurally preserves the original build error when the final dev-dependency prune also fails; the prune warns and may leave the dev toolchain for manual cleanup.
- An empty `dist/` is no longer accepted as a concurrent winner; this build retains and retries its staged emit instead.
- Deterministic tests now cover an unreapable strand, failed old-output removal, concurrent-winner discard, empty-directory rejection, vanished staging, and retry-cap exhaustion. The real-process smoke narrows from three twelve-wide rounds to one four-way round while deterministic faults cover each publication branch without destabilizing unrelated process-heavy suites. A publish failure after old-output removal fails loudly and may leave `dist/` absent.

## [4.1.3] - 2026-08-14

### Changed

- `dist/` is now published by retrying this build's own `rename` instead of waiting on another build. A rename failure yields only when `dist/` already exists (an existence check, not an errno check, so platforms that report a different code for rename-onto-existing-directory still behave correctly); otherwise the staging tree is retained and the rename retried, so this build can publish its own output rather than wait on a concurrent winner's scheduling. This replaces the bounded poll shipped in 4.1.2, which could still fail a build whose concurrent winner was descheduled past the poll window.
- Staging-reaper documentation now states its precise guarantee: only pids already gone at probe time are eligible; pid reuse between probe and removal remains inherent to pid-based reaping.
- Swap coverage now includes the deterministic slow-winner regression, and concurrent-storm failures surface the build's stderr instead of only its exit code.

## [4.1.2] - 2026-08-14

### Changed

- `scripts/build.mjs` now reaps `dist.staging.<pid>` directories stranded by dead builds (SIGKILL or crash mid-emit) at the start of every build, using a signal-0 liveness probe so live concurrent builds are never touched. Reaping is best-effort: an unreapable strand warns instead of failing the build.
- The race-loss check now polls briefly for a mid-swap concurrent winner before declaring failure, closing the window identified in the v4.1.1 review where a losing build could spuriously exit 1 while the winner was between its own `rm` and `rename`.
- `scripts/prepare.mjs` prunes the dev toolchain in a `finally` (even when the build fails) and forwards build output on success, so install-time diagnostics such as the concurrent-swap race-loss warning are no longer swallowed.
- New automated coverage for the staging swap: failed builds preserve the previous `dist/`, successful builds purge stale files and copy the runtime assets, dead-pid staging dirs are reaped while live ones survive, and concurrent builds all succeed.

## [4.1.1] - 2026-08-14

### Changed

- `scripts/build.mjs` now emits into a pid-scoped `dist.staging.<pid>` directory, so concurrent builds (pack-triggered `prepare`, parallel lanes) cannot clobber each other's staging tree or swap a partial emit into `dist/`. A build that loses the swap race to a concurrent winner normally exits 0 (the winner's tree is an equivalent fresh emit; a narrow timing window can still surface the loss as a loud failure); `rm(dist)` failures always fail loudly. Ports the build hardening reviewed in pi-cursor-sdk v0.3.0.

## [4.1.0] - 2026-08-13

### Changed

- The Pi extension manifest now loads precompiled `dist/index.js` instead of transpiling the ~19kloc TypeScript graph through jiti. This removes the transpile cost on cold starts and after cache invalidation (fresh installs, `pi update`, cache eviction); warm starts with a hot jiti cache were already at parity. A `prepare` lifecycle script builds `dist/` on install and update, including Pi's `npm install --omit=dev` git-install flow, prunes the dev toolchain back out afterwards, and copies the runtime sibling assets (`mcp-keyring-helper.cjs`, `mcp-script-worker.mjs`, `app-bridge.bundle.js`) into `dist/`.

## [4.0.2] - 2026-08-09

### Fixed

- Preserved compact search settings across pagination and clarified recovery when an explicit server does not own a requested tool.

## [4.0.1] - 2026-08-08

### Fixed

- Paginated server tool catalogs with bounded ranges, explicit continuation calls, a 100-item page cap, and out-of-range recovery instead of dumping every tool.
- Ranked typo suggestions by same-server edit distance, rejected oversized guessed names before ranking, avoided connecting on cached-name misses, and removed full-catalog error dumps.
- Let `mcp_script` process full raw MCP results before model-facing output guards, and kept overflow summaries distinct from real `structuredContent`.
- Omitted stale catalog counts from tool guidance and emitted the large direct-tool advisory only once per resolved tool set.

## [4.0.0] - 2026-08-08

### Changed

- **BREAKING:** Removed regex tool search and the `regex: true` input. Ranked substring and token search remains available.
- **BREAKING:** Removed the legacy `settings.hostConfigDiscovery: "prompt"` value. Existing `"prompt"` settings are treated as `"off"`; use `"on"` to load detected host configs.
- Proxy and direct tool calls now share one execution path, keeping output guarding, recovery, UI handling, and raw MCP result details consistent.
- Removed unused internal APIs, compatibility modules, and dependencies, reducing non-test source by about 805 lines and the installed footprint by about 56 MB.

## [3.0.1] - 2026-08-07

### Changed

- The MCP footer status now defaults to compact `MCP connected/enabled`. Set `settings.mcpFooterStatus` to `"full"` to restore the previous detailed text.

## [3.0.0] - 2026-08-06

### Changed

- **BREAKING:** Pi 0.84.0 or later and Node.js 22.19.0 or later are now required. Pi host development dependencies and TypeBox are pinned to the released 0.84.0 contract, while core runtime packages remain optional wildcard peers per Pi package conventions.
- MCP sampling now dispatches through Pi's `ModelRegistry.complete()` so resolved endpoints, custom providers, authentication, and `null` header-deletion markers are preserved by the 0.84 request pipeline.
- Direct-tool schemas now use Pi 0.84's bundled TypeBox APIs directly, stale tools use the supported active-tool deactivation flow instead of compatibility probes for non-contract host APIs, and renderer hints honor configured Pi keybindings.
- Project MCP configuration and project-local host imports now respect Pi 0.84's project trust decision. They are not read and cannot start servers unless the project is trusted.
- Custom MCP panels now open only in TUI mode; non-TUI UI clients receive text status or command guidance.

### Fixed

- Stopped tokenless discovery requests, sandboxed MCP app documents, unrelated child windows, and app-opened popups from gaining session authority; discovery now serves a non-sensitive landing page, app HTML loads with a separate resource-only token, host messages accept only the app frame as their source, and the app response enforces sandboxing even when opened as a top-level page.

## [2.19.0] - 2026-08-03

### Added

- `mcp_script` now records each search, describe, and call with its input, outcome, and duration in result details; emitted, returned, and console values retain readable Maps, Sets, cycles, functions, symbols, and BigInts. Its docs now lead with the plain JavaScript agents write and position it as the primary MCP multi-call workflow surface.
- Documented how to hide the bundled `mcp-scripting` Pi skill while keeping the adapter extension installed. Thanks @aryzing for issue #267.
- Documented Linux revoked-keyring recovery in the OAuth guide and `_meta.ui.visibility` behavior in the MCP UI guide.

### Changed

- `mcp_script` is now registered by default for trusted JavaScript MCP multi-call workflows, while `mcp` remains the right tool for status, discovery, auth, and single calls. Set `settings.scriptMode` to `false` to hide the tool.

### Fixed

- `mcp_script` traces now include missing describe attempts, and shared acyclic values no longer render as circular in script output formatting.

## [2.18.0] - 2026-08-02

### Added

- Added `settings.freezeDirectTools` to keep direct MCP tool registration stable after initial sync while preserving explicit reconnect refreshes. Thanks @ddfourtwo for PR #254.
- Added best-effort Linux OAuth credential recovery when Pi inherits a revoked session keyring, allowing explicit re-authentication through a fresh `keyctl` session helper. Thanks @anthod0 for issue #248 and the validation prototype.
- Ranked, paginated MCP tool search: best matches come first in a short page of 12 instead of an unranked dump of every match with full schemas, so the model stops guessing and each search costs a fraction of the tokens. Misses on describe/call now return top-5 "Did you mean" suggestions, letting the model self-correct a typo or missing prefix in the same turn instead of burning a round trip.
- Optional `approveTools` patterns (global and per-server) add the missing middle tier between "tool runs instantly" and "tool hidden entirely": flag risky tools and Pi asks before running them — Allow once / Allow for session / Deny — across proxy, direct, resource, and iframe-originated calls. Safe tools keep full speed; a deny is a normal result the model adapts to, not a crash.
- Opt-in `mcp_script` trusted JavaScript MCP scripting turns N-step jobs into one call: loop, filter, and chain tools for tool-restricted subagents where every round trip costs child context. Scripts discover tools with `await tools.search({ query })`, inspect exact shapes with `await tools.describe({ path })`, and call them with `tools.call(path, args)` — no more guessing names from outside the script. A runaway script can never freeze Pi itself: scripts run isolated from the main process and are force-stopped at their time limit, even if stuck in an infinite loop. Result details include a `calls` trace of every invoked path and outcome, and a bundled `mcp-scripting` skill teaches the full workflow on demand. Every scripted call still goes through auth, output guarding, and the approval gate.
- HTTP connection failures are now probe-classified into a plain-language diagnosis (for example "endpoint returned HTML (200) — this URL does not appear to speak MCP") instead of an opaque "fetch failed", so setup mistakes are fixed in seconds. Healthy connections are never probed.
- Tool parameters render as compact TypeScript shapes (`{ query: string; limit?: number }`) in describe and search, replacing multi-line schema dumps — the model reads less and acts sooner, with the previous formatting kept as a fallback for exotic schemas.
- `/mcp setup` gained curated one-click presets (DeepWiki, Context7, Notion, GitHub, Chrome DevTools): pick, preview the exact config write, confirm — new servers in under a minute with no hand-typed setup.

The ranked search scoring, did-you-mean suggestions, approval patterns, endpoint shape probe, TypeScript-shaped schemas, and codemode design in this release are adapted from [Executor](https://github.com/UsefulSoftwareCo/executor) by Rhys Sullivan (@RhysSullivan). Thanks Rhys.

### Fixed

- Brought MCP Apps UI hosting in line with the current spec: provider HTML now runs in a real sandbox, gets a restrictive default CSP even when the resource omits one, and `_meta.ui.visibility` is honored so app-only tools stay out of the model tool list while model-only tools cannot be called from the UI.
- MCP Apps UI sessions are now easier to open from Moshi and remote terminals: the local UI server uses Moshi-discoverable low ports, answers preview discovery probes, serves a loopback-only landing shell, prints Moshi/SSH access hints for remote sessions, and fits the host shell better in narrow in-app browsers. UI-submitted model context is now captured as a bounded handoff, wakes the agent like prompts and intents, and remains available through `mcp({ action: "ui-messages" })` after the UI closes.

## [2.17.0] - 2026-07-31

### Added

- Added `settings.mcpFooterStatus` to compact or hide the persistent MCP footer status. Thanks @jwintz for issue #5.
- Added per-server OAuth `authorizationParams` for provider-specific authorization URL parameters such as Google's `access_type=offline`, while rejecting OAuth flow-owned parameter overrides. Thanks @hank-warren for issue #238.

### Fixed

- Added a best-effort absolute-path fallback for loading the `@napi-rs/keyring` native binding when compiled Pi/Bun cannot resolve the package loader. Thanks @sgiath for issue #230.
- Bound collapsed MCP tool result rendering by character count as well as line count, preventing huge single-line results from slowing long TUI sessions. Thanks @Whisperfall for issue #249.
- Let configured `oauth.scope` override OAuth discovery scopes during authorization flows. Thanks @viggy28 for issue #225 and @adity982 for PR #226.

## [2.16.0] - 2026-07-30

### Added

- Added an optional per-server `toolPrefix` override for direct MCP tools, prompts, and proxy summaries, falling back to the global prefix when unset. Thanks @FurryWolfX for issue #229.
- Added an advisory warning when resolved direct tools pass the documented 75-tool threshold, with no cap or enforcement. Thanks @JasonLandbridge for issue #240.

### Changed

- Restored the MCP SDK v1 client for compatibility with deployed MCP servers and OAuth providers. This rollback temporarily removes SDK v2-only protocol negotiation while retaining OAuth issuer binding and callback issuer validation. Thanks @hyknerf for PR #237 and issue #236, @leonfox28 for issue #227, and @JorelLatraille for issue #241.

### Fixed

- Avoided a double-close race when disconnecting MCP connections by letting the SDK client own transport shutdown. Thanks Szymon Wiszczuk (@golota60) for PR #235.
- Prevented `/mcp` and `/mcp-auth` from crashing when the OS OAuth credential store is unavailable.
- Stored oversized OAuth credential payloads as secure-store manifests plus chunks, so Windows Credential Manager value limits no longer block OAuth completion for large token records. Thanks @LysanderdeJong for issue #223.
- Stored OAuth credential payloads as compact JSON, so multiline secrets no longer corrupt gnome-keyring plaintext keyrings. Thanks @hank-warren for issue #239.
- Kept collapsed MCP tool results from re-wrapping full multi-10KB payloads on repeated TUI renders, avoiding composer keystroke lag after large MCP dumps. Thanks @hyknerf for PR #233 and @chapmanb for the held-Text follow-up fix.

## [2.15.0] - 2026-07-25

### Added

- Added native `rmcp-mux` Unix-socket connections for explicitly sharing external MCP server processes across Pi sessions. Thanks j0e1 (@pWoLiAn) for issue #76.
- Added connection-time command resolution for HTTP bearer tokens and headers, OAuth client secrets, and stdio environment values, with `!!` escaping and fail-closed execution. Thanks @estrizhok for issue #221.

### Fixed

- Treated null optional server URLs as absent and cleaned unpublished runtimes after initialization failures, preventing `not_initialized` sessions with surviving MCP children. Thanks @autopeasant for the diagnosis in issue #222.
- Registered env-selected direct MCP tools before child `agent_start` when their metadata cache must be populated first. Thanks @peedrr for the original report in issue #219.

## [2.14.0] - 2026-07-25

### Added

- Added the global `settings.showStatusIcon` opt-out for plain `MCP: ...` status and connection text while keeping the plug icon enabled by default. Thanks @vaultboy001 for issue #216.

### Fixed

- Deferred implicit OAuth credential-store access until an HTTP server actually challenges for authentication, so unauthenticated remote Streamable HTTP servers work in headless environments. Thanks @vdom-1 for issue #218.
- Accepted draft-07 tool output schemas alongside JSON Schema 2020-12 while preserving structured-content validation. Thanks Daniel Marbach (@danielmarbach) for issue #217.

## [2.13.0] - 2026-07-25

### Added

- Added a versioned, sanitized MCP runtime status snapshot on Pi's shared event bus for extensions, without connecting lazy servers or exposing SDK internals. Thanks Ludev (@ludevdot) for issue #110.
- Added opt-in host-specific MCP config discovery with source/provenance and conflict reporting. Standard shared and Pi-owned config precedence remains unchanged, and external host files are never written or silently executed. Thanks @lsmir2 for issue #169.
- Added opt-in metadata-only JSONL MCP protocol tracing with bounded per-session files and redaction. Thanks @66-firebat for issue #45.
- Added per-server `includeTools` allowlists with exact-name and glob matching for proxy, direct-tool, and `/mcp` panel surfaces. Thanks Finn (@finnvyrn) for issue #136.
- Made `mcp({ connect: "server" })` refresh an already connected server instead of reusing stale tool metadata. Thanks Sebastiano Poggi (@rock3r) for issue #28 and @theflysurfer for the refresh analysis.
- Added a plug icon prefix to MCP footer status text. Thanks Felipe Cadal (@cadal-cw) for issue #145.
- Discovered user-global MCP configs from `~/.agents/mcp.json` and `~/.agents/mcp/mcp.json`. Thanks David Jadczyk (@davidjadczyk) for issue #117.
- Accepted JSONC-style comments and trailing commas in MCP JSON config files. Thanks @GoCoder7 for issue #124.

### Changed

- Measured and spilled oversized raw MCP result details as compact JSON instead of pretty-printed JSON, reducing hot-path allocation and event-loop work. Thanks José Maia (@glitch-ux) for issue #214 and PR #215.
- Renamed generated MCP resource tools from `get_<resource>` to `read_<resource>` to match the MCP `resources/read` operation. Thanks @vdom-1 for issue #185.

### Security

- Moved persistent OAuth credentials from plaintext `tokens.json` files into the operating system credential store, with one-way legacy import and fail-closed behavior when secure storage is unavailable. Thanks Sam Atkins (@atkinsam) for issue #180.

### Fixed

- Skipped `resources/list` for MCP servers that do not advertise the `resources` capability, matching the existing prompt discovery gate and silencing the SDK v2 debug line that tools-only servers printed on every connect. Thanks Aleksandr Davydenko (@kotuke) for PR #213.
- Made the MCP footer show enabled configured servers as the primary count, with active connections as secondary state, so lazy servers no longer look broken before first use or after idle shutdown. Thanks blumlaut (@Blumlaut) for issue #93.
- Show the actual proxied MCP server/tool name in `mcp` tool results. Thanks Finn (@finnvyrn) and @dillontkh for issue #68.
- Removed the remaining TypeScript import cycles reported by `madge`. Thanks @av1155 for issue #101.

## [2.12.1] - 2026-07-24

### Fixed

- Restored the SDK v1 dependency required by the MCP Apps bridge during Pi managed installs, where peer dependencies are intentionally not auto-installed. Thanks Nikolai Ugelvik (@NikolaiUgelvik), @warmwaffles, and @max-miller1204 for issue #212.

## [2.12.0] - 2026-07-24

### Added

- Added MCP prompts support as Pi slash commands under the `mcp__<server>__<prompt>` namespace, with capability-gated discovery, cache-backed startup registration, argument validation, lazy dispatch, and `/mcp prompts` listing. Thanks to Egor Egorov (@ee92) for PR #203.
- Hot-loaded refreshed direct MCP tools after metadata reconnects, lazy connects, direct-tool panel changes, and MCP list-change notifications. Thanks Devin Bost (@devinbost) for PR #72.
- Migrated the MCP client and interactive visualizer to the exact-pinned MCP SDK v2 beta.5 packages, with automatic protocol negotiation and client conformance coverage. Thanks Matt Carey (@mattzcarey) for PR #210.
- Added disabled MCP server definitions plus `/mcp disable` and `/mcp enable` project-local overrides that preserve visibility while preventing execution. Thanks Ömer Ulusoy (@ulusoyomer) for PR #61.
- Added argument completions for `/mcp` subcommands and reconnect/logout server names. Thanks @sting8k for PR #8.
- Surfaced MCP connection failure reasons from bounded stdio diagnostics in status output and the `/mcp` panel, with a shortcut to copy the selected failure. Thanks @parkuman for PR #197.
- Added Codex MCP imports from `.codex/config.toml`, with fallback to the existing JSON config. Thanks @npo-mmenke for PR #31.
- Added explicit OpenCode V1 MCP imports from global and project `opencode.json` files, including nested config merging and environment interpolation. See PR #25.
- Added environment-variable interpolation for HTTP MCP server URLs, with missing URL variables failing closed before requests are sent. Thanks @ozeias for PR #206.
- Added `settings.oauthDir` to store MCP OAuth credentials in a project-specific directory, with `MCP_OAUTH_DIR` still taking precedence. Thanks @Termina1 for PR #105.
- Added `lazy-keep-alive` lifecycle mode for MCP servers that should start on first use and then stay resident with health-check reconnects. Thanks @ricardoraposo for PR #143.
- Added `MCP_UI_VIEWER=none` / `off` / `disabled` to suppress MCP UI browser or Glimpse windows while keeping inline tool results available. Thanks @stevekrouse for PR #172.
- Surfaced MCP server `instructions` from the initialize handshake: captured at connect time, cached alongside tool metadata, shown as a truncated head in the `mcp` proxy tool description, previewed in `mcp({ server: "name" })` listings, and available in full via the new `mcp({ instructions: "name" })` mode. Thanks @JeongJuhyeon for issue #188 and PR #189.
- Added `createMcpAdapter({ config, configPath })` for isolated SDK configuration and file-path overrides. Thanks @Cansiny0320 for PR #86.

### Changed

- Removed stale hot-loaded direct tools from Pi's registry when `pi.unregisterTool()` is available, while preserving active-tool deactivation fallback for older Pi hosts.
- Deferred loading the regex safety checker until regex search is used, improving startup time. Thanks @kaushikgopal for PR #175.
- Declared Pi host packages as optional peer dependencies with exact development pins, reducing extension install footprint and avoiding host version conflicts. Thanks @t0dorakis for PR #200.

### Fixed

- Started MCP initialization at extension load when any server is configured with `lifecycle: "eager"` or `"keep-alive"`, so hosts that drive Pi programmatically without `session_start` still connect startup servers. Thanks Brian Gebel (@ductiletoaster) for PR #170.
- Enforced normalized standard `_meta.ui.csp` and OpenAI-compatible `_meta["openai/widgetCSP"]` metadata with response headers while preserving provider HTML. Thanks @IdoHadar for PR #195.
- Avoided MCP renderer crashes without a TUI theme and preserved status-bar updates with plain fallback text. Thanks @fankangsong for PR #183.
- Abandoned MCP initialization quietly when a session is disposed during eager or keep-alive connection setup. Thanks @luisfontes for PR #192.
- Fenced MCP runtime ownership across Pi reloads so stale callbacks and late connections cannot outlive their session. Thanks @uuunk (Paul Lorsbach) for PR #202.
- Added `toolPrefix: "mcp"` support for `mcp__<server>_<tool>` names across direct and proxy MCP tool paths. Thanks @riicodespretty for PR #99.
- Sanitized dotted MCP tool names before registering them with Pi. Thanks @benjaminrickels for PR #190.
- Reconnected OAuth MCP servers automatically after successful panel or `/mcp-auth` authorization, and made panel reconnect force a fresh connection like `/mcp reconnect`. Thanks @mightymatth for issue #171.
- Recovered stale Streamable HTTP MCP sessions that report `-32000 Server not initialized` after a server restart. Thanks @vicary for issue #184.
- Kept npm cache lookups working on Windows by resolving `npm` through `cross-spawn`. Thanks @zeyadhost for PR #201.
- Kept direct MCP tool registration working when a host TypeBox shim does not expose `Type.Unsafe`. Thanks @RaviTharuma for PR #198.
- Kept exact `npx` package specs from reusing a different same-name package version from npm's `_npx` cache. Thanks @danhrahal for issue #178.
- Kept POST-only Streamable HTTP servers on the Streamable HTTP transport when the optional GET stream returns 405. Thanks @ramhaidar for issue #204.
- Kept manual OAuth `auth-start` / `auth-complete` flows from being invalidated by keep-alive health checks, and made reserved manual callback states show a manual completion page instead of a CSRF error. Thanks @oozle for issue #207.
- Accepted object-valued `mcp.args` in addition to JSON strings, avoiding double-encoded tool arguments while preserving provider-compatible string calls. Thanks @johnny-smitherson for issue #205.
- Collapsed long single-line MCP results according to terminal-wrapped visual lines. Thanks @xz-dev for PR #181 and @maxpaulus43 for PR #177.
- Recovered Streamable HTTP MCP sessions after a server restart invalidates the previous session ID. Thanks @damselem for PR #194.
- Used server-advertised OAuth protected-resource metadata during authorization so resource servers can point Pi at the correct authorization server. Thanks @jameswarren for issue #173 and PR #174.
- Dropped inherited HTTP auth when a higher-precedence MCP config repoints a server URL, while preserving explicit OAuth disable flags. Thanks @ductiletoaster for PR #182.

## [2.11.0] - 2026-07-03

### Changed

- Restored the tracked npm lockfile for reproducible installs and downstream packaging. Thanks @fmoda3 for issue #71.

### Added

- Added default-on MCP output guarding with temp-file spillover for oversized text results, compact summaries for large proxy result details, and `settings.outputGuard` tuning. Thanks @tmustier for PR #160.

### Fixed

- Defaulted stdio MCP servers without an explicit `cwd` to the Pi session cwd so relative server output lands in the workspace. Thanks @TimoFreiberg for PR #152.
- Kept multiline/control MCP panel metadata from corrupting rows and made Keep & Close save dirty changes. Thanks @gpmarques for issue/PR #14, @Vahor for issue #115, and @markokocic for issue #134/PR #135.
- Preserved `--` separators when resolving `npx` wrapper commands so subcommand flags are not consumed by tools like `dotenv-cli`. Thanks @sherif-fanous for issue #15.
- Merged partial per-server Pi overrides into imported MCP server definitions instead of replacing the full server entry. Thanks @cfbraun for issue #94.
- Fixed the `pi-mcp-adapter` bin entrypoint when invoked through installed symlinks, so `init` runs instead of silently exiting. Thanks @cfbraun for issue #95.
- Normalized direct MCP tool schemas so draft metadata and strict top-level additional properties do not break Pi registration. Thanks @marchellodev for issue #2/PR #3 and @comtihon for PR #144.
- Routed interactive `/mcp-auth` OAuth URLs through Pi UI notifications so long authorization links remain intact instead of being truncated by raw terminal output. Thanks @feoh for issue #147/PR #148.
- Respected configured HTTP headers before implicit OAuth auto-detection so API-key/custom-header MCP servers do not trigger OAuth DCR. Thanks @OnlyXianzo for issue #158.
- Propagated Pi abort signals into MCP connect, resource, and tool requests so cancelled calls settle promptly. Thanks @xz-dev for PR #159 and @murrayju for PR #149.
- Re-flagged failed MCP tool calls (`tool_error`/`call_failed`) as errors so they are recorded as failures (`isError: true`) instead of successes. Thanks @ishinder for PR #157.
- Honored configured `requestTimeoutMs` during MCP connection, discovery, tool, resource, and UI proxy requests. Thanks @mizuikki for PR #155 and @danecando for PR #62.
- Rendered successful MCP `structuredContent` when servers return it without `content`. Thanks @dovixman for PR #146.

## [2.10.0] - 2026-06-13

### Added

- Added manual remote/headless OAuth proxy actions for copying authorization URLs and completing pasted redirect URLs or codes. Thanks @Gabrielgvl for PR #120.

### Fixed

- Honored user `tui.select.*` keybindings in MCP management, setup, and auth panels. Thanks @owenniles for PR #138.
- Included configured OAuth scopes in authorization-code flows while preserving token endpoint authentication method selection. Thanks @carlosdagos for PR #140.
- Fixed MCP elicitation on stock Pi, including form dialogs with validation and review, consent-based URL handling, URL-required errors, completion notifications, and TUI-only browser navigation. Thanks @dmmulroy for PR #139.
- Expanded MCP schema formatting for nested `anyOf`/`oneOf` variants, `const` discriminators, nested object properties, and array items.

## [2.9.0] - 2026-06-04

### Added

- Added MCP elicitation support with Pi form prompts and browser-opening URL requests.

### Fixed

- Rejected non-http/https MCP URL elicitations before prompting or opening a browser.
- Preserved empty string form values for MCP string elicitations unless schema constraints reject them.

## [2.8.0] - 2026-05-25

### Added

- Added per-server OAuth `redirectUri`, `clientName`, and `clientUri` overrides for pre-registered callbacks and dynamic client metadata.

### Fixed

- Avoided OAuth callback port exhaustion by starting the callback server lazily and using OS-assigned ports for dynamic OAuth flows.
- Re-register dynamic OAuth clients before browser auth when cached redirect URI metadata is missing or no longer matches the active callback URI.

## [2.7.0] - 2026-05-22

### Added

- Added TUI call rendering for MCP proxy and direct tool inputs. Thanks @dmmulroy for PR #102.

### Fixed

- Hardened OAuth credential storage paths against server-name path traversal without rejecting valid configured server names.
- Rejected unsafe regex-mode MCP search patterns before executing them.

## [2.6.1] - 2026-05-13

### Added

- Added `/mcp logout <server>` to clear stored OAuth credentials and disconnect the server. Thanks @mattzcarey for PR #96.

### Fixed

- Cancel pending OAuth callbacks when logging out of an MCP server.

## [2.6.0] - 2026-05-10

### Added

- Added a no-argument `/mcp-auth` OAuth picker and in-panel auth shortcut for OAuth-capable MCP servers.
- Added compact collapsed rendering for MCP proxy and direct-tool result rows while keeping full tool results available when expanded.

### Changed

- Migrated Pi runtime dependencies and imports from deprecated `@mariozechner/*` packages to `@earendil-works/*` packages.

### Fixed

- Re-register dynamic OAuth clients during fresh auth when cached DCR client info exists without tokens, avoiding dead authorization URLs after server-side client invalidation.
- Kept OAuth tokens, dynamic client info, PKCE verifiers, and OAuth state bound to the server URL so stale credentials cannot be reused after a server URL changes.
- Kept the `/mcp-auth` OAuth picker search focused on OAuth server rows and prevented hidden panel shortcuts from unexpectedly launching auth.
- Kept long MCP error results expanded in compact tool result rendering.

## [2.5.4] - 2026-05-04

### Changed

- Ignored npm lockfiles and removed checked-in `package-lock.json` files.

### Fixed

- Resolved `${VAR}` and `$env:VAR` placeholders in HTTP bearer tokens.
- Honored MCP sampling `modelPreferences.hints` before falling back to the current/default model.

## [2.5.3] - 2026-05-01

### Added

- Added environment variable and `~` expansion for stdio server `cwd` values.

## [2.5.2] - 2026-04-29

### Fixed

- Respected `PI_CODING_AGENT_DIR` for Pi-owned MCP config and state files, including metadata cache, npx cache, onboarding state, OAuth credentials, and `pi-mcp-adapter init` writes.

## [2.5.1] - 2026-04-24

### Fixed

- Changed OAuth browser callbacks to `http://localhost:<port>/callback` for pre-registered clients such as Slack MCP. Thanks @shenal for PR #53.

## [2.5.0] - 2026-04-24

### Added

- Added MCP `sampling/createMessage` support with conservative human approval by default and opt-in `settings.samplingAutoApprove` for non-interactive flows.
- Added configured Vitest coverage for OAuth provider authorization fallback behavior.
- Added `test:oauth-provider` for running the root OAuth provider node test with the required TypeScript loader.

### Fixed

- Applied `settings.authRequiredMessage` to proxy and direct-tool auth-required paths, including non-UI `autoAuth` failures.
- Fixed `/mcp-auth <server>` reporting success for expired stored OAuth tokens without forcing the SDK refresh/re-auth flow.
- Kept `mcp` search focused on MCP tools and added a direct-call hint when native Pi tools are accidentally routed through the proxy.

## [2.4.2] - 2026-04-22

### Fixed

- Migrated extension tool schemas from `@sinclair/typebox` to `typebox` 1.x so packaged installs follow Pi's current extension runtime contract.

### Changed

- Replaced the legacy `@sinclair/typebox` runtime dependency with `typebox`.

## [2.4.1] - 2026-04-22

### Added

- Added standard-MCP-first config discovery: `~/.config/mcp/mcp.json` and project `.mcp.json` now load automatically, with Pi-owned files preserved as override layers.
- Added `pi-mcp-adapter init` as a native post-install helper that detects host-specific MCP configs and scaffolds Pi compatibility imports without using the old raw GitHub downloader flow.
- Added first-run onboarding inside the extension: `/mcp` now shows shared-config hints or actionable empty states, and `/mcp setup` opens a guided setup flow for compatibility imports, minimal `.mcp.json` scaffolding, detected config paths, RepoPrompt quick-add, and exact before/after write previews.
- Added automatic Pi-core reload after setup or direct-tool config changes, using the same flow as `/reload` so freshly configured direct tools can appear without a manual restart.
- Added a dedicated Pi-owned onboarding state file so shared-config hints behave as one-time guidance instead of repeating every session.

### Changed

- Updated config precedence to prefer shared MCP files first, then Pi overrides, with `.pi/mcp.json` acting as the final Pi-specific project override.
- Updated Claude Code compatibility probing to prefer modern Claude MCP config locations before legacy paths.
- Updated project scaffolding so generated `.mcp.json` files are safe minimal shells instead of fake placeholder servers that fail on first reload.
- Updated the setup panel and README for clearer first-run guidance, improved spacing, and a more digestible shared-MCP-first setup story.

## [2.4.0] - 2026-04-13

### Added

- `settings.disableProxyTool` to hide the `mcp` proxy tool once configured direct tools are fully available from cache. Thanks @tanavamsikrishna for PR #41.
- Per-server `excludeTools` to hide specific MCP tools/resources by original or prefixed name across direct tools, proxy discovery, and the `/mcp` panel. Thanks @ahmadaccino for issue #36.
- `settings.autoAuth` to optionally trigger OAuth automatically from proxy/direct tool usage, then rerun the original blocked connect/tool operation once after authentication succeeds. Thanks @unimonkiez for issue #34.

### Fixed

- Regenerated `package-lock.json` so the root lockfile metadata matches `package.json` again, including the declared `open`, `@types/bun`, `@types/open`, and `tsx` entries.
- Kept the `mcp` proxy tool available as a first-session fallback when configured direct tools are still missing cache metadata, avoiding no-tool startup gaps.

## [2.3.5] - 2026-04-13

### Fixed

- Session lifecycle now always tears down OAuth callback state on restart and shutdown, preventing callback-server leaks across session transitions.
- OAuth callback server now calls `unref()` after successful bind so it no longer keeps sub-agent processes alive by itself.
- Strict OAuth port mode now rebinds to the configured callback port when safe, while refusing to switch ports when authorizations are still pending.
- Added focused lifecycle/callback-server regression coverage for teardown, `unref()`, strict rebinding, and pending-auth guardrails.
- Thanks @blai for the investigation and PR #43 that surfaced the sub-agent hang/root lifecycle issues.

## [2.3.4] - 2026-04-12

### Fixed

- OAuth callback handling now allows dynamic-registration flows to fall back to a free local port when the preferred callback port is busy, while keeping pre-registered clients on their exact configured redirect port.
- Documented the new callback-port behavior and added focused auth-flow regression coverage.

## [2.3.3] - 2026-04-12

### Fixed

- Remove the blank footer status line when no MCP servers are configured by clearing the MCP status entry instead of setting it to an empty string. Thanks @HazAT for PR #27.

## [2.3.2] - 2026-04-11

### Added

- Optional `oauth.grantType: "client_credentials"` for non-interactive machine-to-machine OAuth on HTTP MCP servers.

### Fixed

- `/mcp-auth <server>` now handles `client_credentials` without browser/callback flow.
- MCP panel status no longer marks `client_credentials` servers as auth-blocked solely because no stored user tokens exist yet.
- OAuth auth flow now closes temporary transports consistently on success, refresh, and auth removal paths.
- Init paths now preserve debug-level context for previously silent direct-tool bootstrap and lazy-connect failures.

## [2.3.1] - 2026-04-11

### Fixed

- Removed `/mcp-auth-callback`. OAuth auth now hard-cuts to `/mcp-auth <server>` only.

## [2.3.0] - 2026-04-11

### Added

- OAuth callback server initialization on session start and a deprecated `/mcp-auth-callback` command that now points users to `/mcp-auth <server>`.

### Fixed

- OAuth `needs-auth` handling across `/mcp` status/panel, `mcp({ connect })`, `mcp({ tool })`, reconnect flow, lazy/direct tool execution, and startup bootstrap.
- OAuth callback cleanup now cancels by stored OAuth state and closes pending transports on failure/cancel paths.
- Callback server now fails fast when the OAuth callback port is occupied by another process.
- Package manifest test now ignores root `*.test.ts` files.

## [2.2.2] - 2026-04-03

### Fixed

- Session lifecycle teardown now handles repeated `session_start` transitions safely and prevents stale async init results from replacing newer state.
- Shutdown now still runs `gracefulShutdown()` even if metadata cache flushing throws, avoiding leaked MCP processes.
- Proxy/direct tool init error paths now preserve and surface underlying error messages instead of returning generic failures.
- Invalid `mcp` tool `args` now fail by throwing with parse/type context instead of returning non-failing tool payloads.
- Added focused lifecycle regressions tests for stale init cleanup and init-error visibility.

## [2.2.1] - 2026-03-23

### Fixed

- Added `promptSnippet` to MCP proxy tool and direct MCP tools so they appear in the system prompt's Available tools section (required since pi 0.59.0)

## [2.2.0] - 2026-03-16

### Added

- **MCP UI Integration** - Support for the [MCP UI](https://github.com/MCP-UI-Org/mcp-ui) standard. Tools with `_meta.ui.resourceUri` open interactive UIs:
  - Bidirectional AppBridge communication (tool calls, messages, context updates)
  - Works with both stdio and HTTP MCP servers
  - User consent management for tool calls from UI (configurable: never/once-per-server/always)
  - Keyboard shortcuts: Cmd/Ctrl+Enter to complete, Escape to cancel
  - UI prompts/intents trigger agent turns via `pi.sendMessage({ triggerTurn: true })`
  - `mcp({ action: "ui-messages" })` retrieves accumulated messages from UI sessions

- **Session reuse** - When the agent calls the same tool while its UI is already open, results push to the existing window instead of replacing it. Per-call stream IDs with independent sequences. Error results scoped to the individual call.

- **Glimpse integration** - MCP UI opens in a native macOS WKWebView window instead of a browser tab when [Glimpse](https://github.com/hazat/glimpse) is installed (`pi install npm:glimpseui`). Falls back to browser on non-macOS or when unavailable. Override with `MCP_UI_VIEWER=browser` or `MCP_UI_VIEWER=glimpse`.

- **Logger module** (`logger.ts`) - Centralized logging with levels (debug/info/warn/error), contextual child loggers, and `MCP_UI_DEBUG=1` env var.

- **Error types** (`errors.ts`) - Structured errors with recovery hints: `ResourceFetchError`, `ResourceParseError`, `BridgeConnectionError`, `ConsentError`, `SessionError`, `ServerError`, and `wrapError()` helper.

- **Test suite** - 178 tests covering consent manager, UI resource handler, host HTML template, logger, and error types.

- **Interactive visualizer example** (`examples/interactive-visualizer`) - Minimal MCP server demonstrating charts (bar/line/pie/doughnut via Chart.js), bidirectional messaging, and streaming.

### Fixed

- Host-iframe timing: bridge now connects before loading iframe, fixing `ui/initialize` timeout on first load
- All internal `log.info` calls demoted to `log.debug` to eliminate stdout noise during normal use

### Technical Notes

- Uses local minified AppBridge bundle (408KB) to avoid CDN Zod bundling issues
- Serves app HTML from `/ui-app` endpoint instead of blob URLs to avoid iframe issues
- SSE for real-time tool result streaming to browser

## [2.1.2] - 2026-02-03

### Changed

- Added demo video and `pi.video` field to package.json for pi package browser.

## [2.1.0] - 2026-02-02

### Added

- **Direct tool registration** - Promote specific MCP tools to first-class Pi tools via `directTools` config (per-server or global). Direct tools appear in the agent's tool list alongside builtins, so the LLM uses them without needing to search through the proxy first. Registers from cached metadata at startup — no server connections needed.
- **`/mcp` interactive panel** - New TUI overlay replacing the text-based status dump. Shows server connection status, tool lists with direct/proxy toggles, token cost estimates, inline reconnect, and auth notices. Changes written to config on save.
- **Auto-enriched proxy description** - The `mcp` proxy tool description now includes server names and tool counts from the metadata cache, so the LLM knows what's available without a search call (~30 extra tokens).
- **`MCP_DIRECT_TOOLS` env var** - Subagent processes receive their direct tool configuration via environment variable, keeping subagents lean by default.
- **First-run bootstrap** - Servers with `directTools` configured but no cache entry are connected during `session_start` to populate the cache. Direct tools become available after restart.
- Config provenance tracking for correct write-back to user/project/import sources
- Builtin name collision guard (skips direct tools that would shadow `read`, `write`, etc.)
- Cross-server name deduplication for `prefix: "none"` and `prefix: "short"` modes

## [2.0.1] - 2026-02-01

### Fixed

- Adapt execute signature to pi v0.51.0: add signal, onUpdate, ctx parameters

## [2.0.0] - 2026-01-29

### Changed

- **BREAKING: Lazy startup by default** - All servers now default to `lifecycle: "lazy"` and only connect when a tool call needs them. Previously all servers connected eagerly on session start. Set `lifecycle: "keep-alive"` or `lifecycle: "eager"` to restore the old behavior per-server.
- **Idle timeout** - Connected servers are automatically disconnected after 10 minutes of inactivity (configurable via `settings.idleTimeout` or per-server `idleTimeout`). Cached metadata keeps search/list working after disconnect. Set `idleTimeout: 0` to disable.
- `/mcp reconnect` accepts an optional server name to connect or reconnect a single server

### Added

- **Metadata cache** - Tool and resource metadata persisted to `~/.pi/agent/mcp-cache.json`. Enables search/list/describe without live connections. Per-server config hashing with 7-day staleness. Multi-session safe via read-merge-write with per-process tmp files.
- **npx binary resolution** - Resolves npx package binaries to direct paths, eliminating the ~143 MB npm parent process per server. Persistent cache at `~/.pi/agent/mcp-npx-cache.json` with 24h TTL.
- **`mcp({ connect: "server-name" })` mode** - Explicitly trigger connection and metadata refresh for a named server
- **Failure backoff** - Servers that fail to connect are skipped for 60 seconds to avoid repeated connection storms
- **In-flight tracking** - Active tool calls prevent idle timeout from shutting down a server mid-request
- **Prefix-match fallback** - Tool calls with unrecognized names try to match a server prefix and lazy-connect the matching server
- Lifecycle options: `lazy` (default), `eager` (connect at startup, no auto-reconnect), `keep-alive` (unchanged)
- Per-server `idleTimeout` override and global `settings.idleTimeout`
- First-run bootstrap: connects all servers on first session to populate the cache

### Fixed

- Connection close race condition: concurrent close + connect no longer orphans server processes
- **Fuzzy tool name matching** - Hyphens and underscores are treated as equivalent during tool lookup. MCP tools like `resolve-library-id` are now found when called as `resolve_library_id`, which LLMs naturally guess since the prefix separator is `_`.
- **Better "tool not found" errors** - When a server is identified (via prefix match or override) but the tool isn't found, the error now lists that server's available tools so the LLM can self-correct immediately instead of needing a separate list call

## [1.6.0] - 2026-01-29

### Added

- **Unified pi tool search** - `mcp({ search: "..." })` now searches both MCP tools and Pi tools (from installed extensions)
- Pi tools appear first in results with `[pi tool]` prefix
- Details object includes `server: "pi"` for pi tools
- Banner image for README

## [1.5.1] - 2026-01-26

### Changed

- Added `pi-package` keyword for npm discoverability (pi v0.50.0 package system)

## [1.5.0] - 2026-01-22

### Changed

- **BREAKING: `args` parameter is now a JSON string** - The `args` parameter which previously accepted an object now accepts a JSON string. This change was required for compatibility with Claude's Vertex AI API (`google-antigravity` provider) which rejects `patternProperties` in JSON schemas (generated by `Type.Record()`).

### Added

- **Type validation for args** - Parsed args are now validated to ensure they're a JSON object (not null, array, or primitive). Clear error messages for invalid input.
- **`isError: true` on error responses** - JSON parse errors and type validation errors now properly set `isError: true` to indicate failure to the LLM.

### Migration

```typescript
// Before (1.4.x)
mcp({ tool: "my_tool", args: { key: "value" } });

// After (1.5.0)
mcp({ tool: "my_tool", args: '{"key": "value"}' });
```

## [1.4.1] - 2026-01-19

### Changed

- Status bar shows server count instead of tool count ("MCP: 5 servers")

## [1.4.0] - 2026-01-19

### Changed

- **Non-blocking startup** - Pi starts immediately, MCP servers connect in background. First MCP call waits only if init isn't done yet.

### Fixed

- Tool metadata now includes `inputSchema` after `/mcp reconnect` (was missing, breaking describe and error hints)

## [1.3.0] - 2026-01-19

### Changed

- **Parallel server connections** - All MCP servers now connect in parallel on startup instead of sequentially, significantly faster with many servers

## [1.2.2] - 2026-01-19

### Fixed

- Installer now downloads from `main` branch (renamed from `master`)

## [1.2.1] - 2026-01-19

### Added

- **npx installer** - Run `npx pi-mcp-adapter` to install (downloads files, installs deps, configures settings.json)

## [1.1.0] - 2026-01-19

### Changed

- **Search includes schemas by default** - Search results now include parameter schemas, reducing tool calls needed (search + call instead of search + describe + call)
- **Space-separated search terms match as OR** - `"navigate screenshot"` finds tools matching either word (like most search engines)
- **Suppress server stderr by default** - MCP server logs no longer clutter terminal on startup
- Use `includeSchemas: false` for compact output without schemas
- Use `debug: true` per-server to show stderr when troubleshooting

## [1.0.0] - 2026-01-19

### Added

- **Single unified `mcp` tool** with token-efficient architecture (~200 tokens vs ~15,000 for individual tools)
- **Five operation modes:**
  - `mcp({})` - Show server status
  - `mcp({ server: "name" })` - List tools from a server
  - `mcp({ search: "query" })` - Search tools by name/description
  - `mcp({ describe: "tool_name" })` - Show tool details and parameter schema
  - `mcp({ tool: "name", args: {...} })` - Call a tool
- **Stdio transport** for local MCP servers (command + args)
- **HTTP transport** with automatic fallback (StreamableHTTP → SSE)
- **Config imports** from Cursor, Claude Code, Claude Desktop, VS Code, Windsurf, Codex
- **Resource tools** - MCP resources exposed as callable tools
- **OAuth support** - Token file-based authentication
- **Bearer token auth** - Static or environment variable tokens
- **Keep-alive connections** with automatic health checks and reconnection
- **Schema on-demand** - Parameter schemas shown in `describe` mode and error responses
- **Commands:**
  - `/mcp` or `/mcp status` - Show server status
  - `/mcp tools` - List all tools
  - `/mcp reconnect` - Force reconnect all servers
  - `/mcp-auth <server>` - Show OAuth setup instructions

### Architecture

- Tools stored in metadata map, not registered individually with Pi
- MCP server validates arguments (no client-side schema conversion)
- Reconnect callback updates metadata after auto-reconnect
- Human-readable schema formatting for LLM consumption
