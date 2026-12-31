import { realpath } from "node:fs/promises";
import { onTestFinished, vi } from "vitest";
import { McpServerManager } from "../../../server-manager.ts";
import { makeTempDir } from "../../fixtures/temp-dir.ts";
import {
  createCallbackHttpFixture,
  type CallbackFixtureOptions,
  type CallbackHttpFixture,
} from "./callback-http.ts";

export interface ConnectionTestContext {
  directory: string;
  defer: (close: () => Promise<unknown>) => void;
  manager: (cwd?: string) => McpServerManager;
  wire: (options?: CallbackFixtureOptions) => Promise<CallbackHttpFixture>;
}

export async function connectionTestContext(): Promise<ConnectionTestContext> {
  const directory = await realpath(await makeTempDir("mcp-connection-test-"));
  const cleanup: Array<() => Promise<unknown>> = [];
  vi.stubEnv("HOME", directory);
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "memory");
  onTestFinished(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    try {
      for (const close of cleanup.reverse()) {
        await close();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
  return {
    directory,
    defer(close: () => Promise<unknown>): void {
      cleanup.push(close);
    },
    manager(cwd?: string): McpServerManager {
      const manager = new McpServerManager(cwd);
      cleanup.push(() => manager.closeAll());
      return manager;
    },
    async wire(options?: CallbackFixtureOptions): Promise<CallbackHttpFixture> {
      const fixture = await createCallbackHttpFixture(directory, options);
      cleanup.push(fixture.close);
      return fixture;
    },
  };
}
