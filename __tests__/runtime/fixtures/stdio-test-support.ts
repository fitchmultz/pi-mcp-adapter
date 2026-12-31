import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";

export function fixtureRoot(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mcp-stdio-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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
