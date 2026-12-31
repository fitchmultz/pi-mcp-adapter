import { realpathSync } from "node:fs";
import { vi } from "vitest";
import { makeTempDirSync } from "../../fixtures/temp-dir.ts";

export function fixtureRoot(): string {
  return realpathSync(makeTempDirSync("mcp-stdio-"));
}

export function frame(method: string): { jsonrpc: "2.0"; method: string } {
  return { jsonrpc: "2.0", method };
}

export function mockPlatform(platform: NodeJS.Platform, home?: string): void {
  vi.doMock(import("node:os"), async (original) => ({
    ...(await original()),
    platform: () => platform,
    ...(home === undefined ? {} : { homedir: () => home }),
  }));
}
