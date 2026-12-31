import { defineConfig } from "vitest/config";

const extras = [
  "__tests__/interactive-visualizer-*.test.ts",
  "__tests__/{quality,ui-host}/**/*.test{,-d}.ts",
];

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    globalSetup: ["./__tests__/global-setup-temp.ts"],
    setupFiles: ["./__tests__/setup-worker-isolation.ts"],
    env: {
      PI_MCP_ADAPTER_TEST_AUTH_STORE: "memory",
    },
    projects: [
      {
        extends: true,
        test: { name: "compat", include: ["__tests__/**/*.test{,-d}.ts"], exclude: extras },
      },
      { extends: true, test: { name: "extras", include: extras } },
    ],
    coverage: {
      provider: "v8",
      include: ["*.ts", "cli.js", "roam/**/*.{ts,tsx}"],
      exclude: ["__tests__/**", "vitest.config.ts"],
    },
  },
});
