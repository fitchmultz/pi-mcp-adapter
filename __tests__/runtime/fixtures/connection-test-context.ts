import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { McpServerManager } from "../../../server-manager.ts";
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
  const directory = await realpath(await mkdtemp(join(tmpdir(), "mcp-connection-test-")));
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
      await rm(directory, { recursive: true, force: true });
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
