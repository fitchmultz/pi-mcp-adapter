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
    include: ["__tests__/**/*.test.ts", "__tests__/**/*.test-d.ts"],
    coverage: {
      provider: "v8",
      include: ["*.ts"],
      exclude: ["__tests__/**", "vitest.config.ts", "cli.js"],
    },
  },
});
