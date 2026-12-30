import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    globalSetup: ["./__tests__/global-setup-temp.ts"],
    setupFiles: ["./__tests__/setup-worker-isolation.ts"],
    env: {
      PI_MCP_ADAPTER_TEST_AUTH_STORE: "memory",
    },
    // expect.requireAssertions is intentionally omitted: test suites (including
    // __tests__/oauth-config.test-d.ts and __tests__/auth/mcp-callback-server.test.ts)
    // contain tests asserting via node:assert/strict, which Vitest's counter does
    // not track. Missing assertions are enforced statically by Oxlint vitest/expect-expect.
    include: ["__tests__/**/*.test.ts", "__tests__/**/*.test-d.ts"],
    coverage: {
      provider: "v8",
      include: ["*.ts", "cli.js", "roam/**/*.{ts,tsx}"],
      exclude: ["__tests__/**", "vitest.config.ts"],
    },
  },
});
