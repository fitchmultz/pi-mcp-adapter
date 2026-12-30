# MCP client conformance tests

Runs the full client conformance matrix (core and OAuth scenarios) from `@modelcontextprotocol/conformance` 0.1.16 (source commit `21a9a2febd7100d7c17ac1021ee7f2ed9f66a1e0`) against the real adapter stack (`conformance/driver.sh` -> `McpServerManager` -> `mcp-auth-flow` + `McpOAuthProvider` + localhost callback server).

`prepare-referee.sh` builds the exact 0.1.16 referee source in a temporary directory (cleaned on exit) and applies `idp-discovery.patch` (backporting [upstream PR #574](https://github.com/modelcontextprotocol/conformance/pull/574) so the cross-app OIDC discovery fixture advertises required metadata fields and signs its ID token with RS256, without altering client assertions or production strictness). Because 0.1.16 predates a `2026-07-28` client profile, the driver selects the legacy profile while modern HTTP wire behavior is covered in `__tests__/sdk-v2-http.test.ts`.

## Run

```sh
npm run lint
npm run test:conformance
# Focused single scenario:
bash conformance/run.sh --scenario initialize
bash conformance/run.sh --scenario auth/metadata-default --verbose
```

Results write to gitignored `conformance/results/` (override with `CONFORMANCE_RESULTS_DIR` or `CONFORMANCE_TIMEOUT_MS`, default 90s). Scenarios run sequentially so pre-registered localhost OAuth callback ports never contend across parallel scenarios, and every scenario in the matrix must pass with zero skips or timeouts.
