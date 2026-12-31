import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";
import { createMockUi } from "./fixtures/manager-peer.ts";

const stdioFixture = join(import.meta.dirname, "fixtures/manager-cwd-server.ts");

describe("McpServerManager configuration", () => {
  it.each([
    { source: "environment", configured: "${MCP_TEST_CWD}/nested" },
    { source: "home", configured: "~/nested" },
    { source: "session", configured: undefined },
    { source: "server", configured: "nested" },
  ] as const)(
    "resolves the $source working directory in a real stdio child",
    async ({ source, configured }) => {
      const t = await connectionTestContext();
      vi.stubEnv("MCP_TEST_CWD", t.directory);
      const session = join(t.directory, "session");
      const explicit = join(t.directory, "nested");
      await mkdir(session);
      await mkdir(explicit);
      const manager = t.manager(session);
      const cwd = source === "server" ? explicit : configured;
      const expectedCwd = {
        environment: explicit,
        home: join(homedir(), "nested"),
        session,
        server: explicit,
      };
      const connection = await manager.connect("demo", {
        command: process.execPath,
        args: [stdioFixture],
        ...(cwd === undefined ? {} : { cwd }),
      });
      await expect(connection.client.callTool({ name: "cwd" })).resolves.toMatchObject({
        content: [
          {
            type: "text",
            text: expectedCwd[source],
          },
        ],
      });
    },
  );

  it.each([false, true])(
    "advertises only enabled callback capabilities (form=%s)",
    async (form) => {
      const t = await connectionTestContext();
      const fixture = await t.wire({ legacy: true });
      const manager = t.manager();
      if (form) {
        manager.setElicitationConfig({ allowUrl: false, ui: createMockUi() });
      }
      await manager.connect("demo", fixture.definition);
      const capabilities = z
        .object({ elicitation: z.unknown().optional(), sampling: z.unknown().optional() })
        .parse(fixture.clientCapabilities());
      expect(capabilities.sampling).toBeUndefined();
      expect(capabilities.elicitation).toEqual(form ? { form: {} } : undefined);
    },
  );

  it.each([
    { method: "initialize", scope: "global" },
    { method: "tools/list", scope: "per-server" },
  ])("enforces the $scope deadline while the server holds $method", async ({ method, scope }) => {
    const t = await connectionTestContext();
    const fixture = await t.wire({ legacy: true });
    const manager = t.manager();
    const definition = { ...fixture.definition };
    delete definition.requestTimeoutMs;
    manager.setDefaultRequestTimeoutMs(250);
    if (scope === "per-server") {
      manager.setDefaultRequestTimeoutMs(5000);
      definition.requestTimeoutMs = 250;
    }
    fixture.delay(method);
    try {
      await expect(manager.connect("demo", definition)).rejects.toThrow(/timed out|timeout/i);
      expect(fixture.started()).toBe(true);
    } finally {
      fixture.release();
    }
  });

  it("lets an explicit zero opt into the SDK default timeout", async () => {
    const t = await connectionTestContext();
    const fixture = await t.wire({ legacy: true });
    const manager = t.manager();
    manager.setDefaultRequestTimeoutMs(2500);
    await manager.connect("demo", { ...fixture.definition, requestTimeoutMs: 0 });
    expect(manager.getRequestOptions("demo")).toBeUndefined();
    expect(manager.getRequestOptions("unconfigured")).toEqual({ timeout: 2500 });
  });
});
