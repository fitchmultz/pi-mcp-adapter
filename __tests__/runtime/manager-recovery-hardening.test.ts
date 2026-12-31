import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { logger } from "../../logger.ts";
import { inspectionStatus } from "../../server-status.ts";
import { withSessionRecovery } from "../../session-recovery.ts";
import type { McpConfig, ServerDefinition } from "../../types.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";
import {
  createInMemoryPeer,
  createMockUi,
  defaultPeerReply,
  stdioDef,
} from "./fixtures/manager-peer.ts";

describe("manager recovery and cleanup", () => {
  it("isolates throwing connectionChangeListener and connectionStateListener independently", async () => {
    const t = await connectionTestContext();
    const manager = t.manager();
    const peer = createInMemoryPeer(t);

    manager.setTransportHooks({
      createStdioTransport: () => peer.clientTransport,
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const stateEvents: string[] = [];
    manager.setConnectionChangeListener(() => {
      throw new Error("change listener failed");
    });
    manager.setConnectionStateListener((name) => {
      stateEvents.push(name);
      throw new Error("state listener failed");
    });

    const connection = await manager.connect("demo", stdioDef);
    expect(connection.status).toBe("connected");
    expect(stateEvents).toEqual(["demo"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("change listener failed"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("state listener failed"));

    expect(() => manager.retire("demo", connection)).not.toThrow();
    expect(stateEvents).toEqual(["demo", "demo"]);
  });

  it("late-settling operations on a retired connection never keep a replacement connection from idling", async () => {
    const t = await connectionTestContext();
    const manager = t.manager();
    const promptGate = Promise.withResolvers<undefined>();
    const completeGate = Promise.withResolvers<undefined>();
    const resourceGate = Promise.withResolvers<undefined>();
    const inFlightGate = Promise.withResolvers<undefined>();

    const peer1 = createInMemoryPeer(t, {
      onRequest: async (method) => {
        if (method === "prompts/get") {
          await promptGate.promise;
        }
        if (method === "completion/complete") {
          await completeGate.promise;
        }
        if (method === "resources/read") {
          await resourceGate.promise;
        }
        return defaultPeerReply(method, {
          tools: {},
          resources: {},
          prompts: {},
          completions: {},
        });
      },
    });
    const peer2 = createInMemoryPeer(t);

    let index = 0;
    manager.setTransportHooks({
      createStdioTransport: () => (index++ === 0 ? peer1.clientTransport : peer2.clientTransport),
    });

    const conn1 = await manager.connect("demo", stdioDef);
    const pendingPrompt = manager.getPrompt("demo", "hello");
    const pendingComplete = manager.complete("demo", {
      ref: { type: "ref/prompt", name: "hello" },
      argument: { name: "x", value: "" },
    });
    const pendingResource = manager.readResource("demo", "file:///a");
    const pendingInFlight = manager.withInFlight("demo", conn1, async () => {
      await inFlightGate.promise;
      return "done";
    });

    const time = vi.spyOn(Date, "now").mockReturnValue(10_000);
    manager.retire("demo", conn1);
    await manager.connect("demo", stdioDef);
    expect(manager.isIdle("demo", 100)).toBe(false);
    time.mockReturnValue(10_200);
    expect(manager.isIdle("demo", 100)).toBe(true);

    promptGate.resolve(undefined);
    completeGate.resolve(undefined);
    resourceGate.resolve(undefined);
    inFlightGate.resolve(undefined);

    expect((await pendingPrompt).messages).toHaveLength(1);
    await expect(pendingComplete).resolves.toMatchObject({ completion: { values: ["alpha"] } });
    expect((await pendingResource).contents).toHaveLength(1);
    await expect(pendingInFlight).resolves.toBe("done");

    expect(manager.isIdle("demo", 100)).toBe(true);
  });

  it("complete() enforces abort before the missing-completions fast path", async () => {
    const t = await connectionTestContext();
    const manager = t.manager();
    const peer = createInMemoryPeer(t, { capabilities: { tools: {} } });

    manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });
    await manager.connect("demo", stdioDef);

    const params = {
      ref: { type: "ref/prompt" as const, name: "hello" },
      argument: { name: "q", value: "a" },
    };

    await expect(manager.complete("demo", params)).resolves.toEqual({
      completion: { values: [] },
    });

    const callerAbort = AbortSignal.abort(new Error("caller aborted complete"));
    await expect(manager.complete("demo", params, callerAbort)).rejects.toThrow(
      "caller aborted complete",
    );

    const runtimeController = new AbortController();
    manager.setRuntimeSignal(runtimeController.signal);
    runtimeController.abort(new Error("runtime aborted complete"));
    await expect(manager.complete("demo", params)).rejects.toThrow("runtime aborted complete");
  });

  it("guards throwing metadataListChangedListener across tools, prompts, resources, and skills", async () => {
    const t = await connectionTestContext();
    const fixture = await t.wire({
      legacy: true,
      inbound: true,
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    });
    const manager = t.manager();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const seenReasons: string[] = [];
    manager.setMetadataListChangedListener((_name, reason) => {
      seenReasons.push(reason);
      throw new Error(`listener boom on ${reason}`);
    });

    await manager.connect("demo", fixture.definition);
    const connection = requireValue(manager.getConnection("demo"));
    fixture.updateCatalogs("fresh");
    fixture.notify("notifications/prompts/list_changed", {});
    fixture.notify("notifications/resources/list_changed", {});
    fixture.notify("notifications/tools/list_changed", {});

    await expect.poll(() => connection.prompts).toEqual([{ name: "fresh" }]);
    expect(connection.promptsInvalidated).toBe(false);
    expect(connection.promptDiscoveryFailed).toBe(false);

    await expect.poll(() => connection.resources).toEqual([{ uri: "file://fresh", name: "fresh" }]);
    // Throwing in resources-list-changed must not skip post-refresh skill rediscovery.
    await expect.poll(() => connection.skillDiscoveryFailed).toBe(false);

    await expect.poll(() => connection.tools.map((tool) => tool.name)).toEqual(["fresh"]);
    expect(seenReasons).toContain("prompts-list-changed");
    expect(seenReasons).toContain("resources-list-changed");
    expect(seenReasons).toContain("tools-list-changed");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("listener boom"));
  });

  it("createClient failure invalidates cached stdioSecrets", async () => {
    const t = await connectionTestContext();
    const manager = t.manager(t.directory);
    const counterPath = join(t.directory, "secret-counter.txt");
    const secretScript = `const fs=require("node:fs");const p=${JSON.stringify(counterPath)};const n=(fs.existsSync(p)?Number(fs.readFileSync(p,"utf8")):0)+1;fs.writeFileSync(p,String(n));process.stdout.write("tok-"+n);`;
    const secretDef: ServerDefinition = {
      command: "synthetic-stdio",
      protocolVersion: "legacy",
      env: { API_TOKEN: `!${process.execPath} -e ${JSON.stringify(secretScript)}` },
    };

    const peer1 = createInMemoryPeer(t);
    const peer2 = createInMemoryPeer(t);

    let transportIndex = 0;
    manager.setTransportHooks({
      createStdioTransport: () =>
        transportIndex++ === 0 ? peer1.clientTransport : peer2.clientTransport,
    });

    // First connect resolves and caches the command secret (count = 1).
    const conn1 = await manager.connect("demo", secretDef);
    expect(await readFile(counterPath, "utf8")).toBe("1");

    // Retire without clearing secrets; then fail inside createClient() on next connect.
    manager.retire("demo", conn1);
    manager.setElicitationConfig({ allowUrl: true, ui: createMockUi() });
    vi.spyOn(Client.prototype, "setRequestHandler").mockImplementationOnce(() => {
      throw new Error("createClient handler boom");
    });
    await expect(manager.connect("demo", secretDef)).rejects.toThrow("createClient handler boom");

    // Because createClient() ran inside the guarded try block, stdioSecrets was invalidated,
    // so the subsequent connect re-executes the command secret (count = 2).
    manager.setElicitationConfig(undefined);
    await manager.connect("demo", secretDef);
    expect(await readFile(counterPath, "utf8")).toBe("2");
  });

  it("prepare() abort after stdio transport creation keeps the stderr tail", async () => {
    const t = await connectionTestContext();
    const manager = t.manager();
    const controller = new AbortController();
    const peer = createInMemoryPeer(t);

    manager.setTransportHooks({
      createStdioTransport: (input) => {
        input.onStderr?.("stdio prepare failure output\n");
        controller.abort(new Error("aborted right after transport creation"));
        return peer.clientTransport;
      },
    });

    await expect(manager.connect("demo", stdioDef, controller.signal)).rejects.toThrow(
      "aborted right after transport creation",
    );
    expect(manager.getStderrTail("demo")).toBe("stdio prepare failure output");
  });

  it.each([false, true])(
    "reports startup and callback-drain errors together (transport close fails: %s)",
    async (failClose) => {
      const t = await connectionTestContext();
      const manager = t.manager();
      const dialog = Promise.withResolvers<undefined>();
      const opened = Promise.withResolvers<undefined>();
      const failed = Promise.withResolvers<undefined>();
      const peer = createInMemoryPeer(t, {
        async onRequest(method) {
          if (method === "tools/list") {
            void peer
              .request("elicitation/create", {
                mode: "form",
                message: "Sign in",
                requestedSchema: { type: "object", properties: {} },
              })
              .catch(opened.reject);
            await opened.promise;
            failed.resolve(undefined);
            throw new Error("setup tools/list failed");
          }
          return defaultPeerReply(method, { tools: {} });
        },
      });
      if (failClose) {
        vi.spyOn(peer.clientTransport, "close").mockRejectedValueOnce(
          new Error("transport close failed"),
        );
      }
      manager.setTransportHooks({
        createStdioTransport(input) {
          input.onStderr?.("server stderr during failed startup\n");
          return peer.clientTransport;
        },
      });
      manager.setElicitationConfig({
        allowUrl: false,
        ui: {
          ...createMockUi(),
          async custom() {
            opened.resolve(undefined);
            await dialog.promise;
            throw new Error("dialog closed");
          },
        },
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const connecting = manager.connect("demo", stdioDef);
      const failure = connecting.catch((error: unknown) => error);
      try {
        await failed.promise;
        await vi.advanceTimersByTimeAsync(30_000);
        const error = await failure;
        assert(error instanceof Error);
        const aggregate: unknown = error instanceof AggregateError ? error : error.cause;
        assert(aggregate instanceof AggregateError);
        const errors: unknown[] = aggregate.errors;
        const messages = errors.map((item) =>
          item instanceof Error ? item.message : String(item),
        );
        expect(messages[0]).toContain("setup tools/list failed");
        expect(messages.slice(1, -1)).toEqual(failClose ? ["transport close failed"] : []);
        expect(messages.at(-1)).toContain("timed out draining");
        expect(manager.getStderrTail("demo")).toContain("server stderr during failed startup");
      } finally {
        dialog.resolve(undefined);
      }
    },
  );

  it.each([false, true])(
    "cancels credential checks on a native HTTP connection (already aborted: %s)",
    async (early) => {
      const t = await connectionTestContext();
      const fixture = await t.wire({ oauth: true });
      const manager = t.manager();
      const connection = await manager.connect(fixture.name, fixture.definition);
      const caller = new AbortController();
      const reason = new Error("credential check cancelled");
      if (early) {
        caller.abort(reason);
      }
      const checking = manager.hasFreshOAuthCredentials(
        fixture.name,
        fixture.definition,
        connection,
        caller.signal,
      );
      caller.abort(reason);
      await expect(checking).rejects.toBe(reason);
    },
  );

  it("inspectionStatus strips ANSI escapes and bounds untrusted failure text", () => {
    const longAnsiFailure = `\u001b[31m${"x".repeat(700)}\u001b[0m`;
    const expectedSummary = `${"x".repeat(497)}...`;

    const bounded = inspectionStatus("failed", 12, longAnsiFailure);
    expect(bounded).toEqual({
      status: `failed 12s ago — ${expectedSummary}`,
      statusIcon: "✗",
      failed: true,
    });

    const emptyAfterSanitize = inspectionStatus("failed", 7, "\u001b[31m\u001b[0m");
    expect(emptyAfterSanitize).toEqual({
      status: "failed 7s ago",
      statusIcon: "✗",
      failed: true,
    });
  });

  it("withSessionRecovery returns a rejected Promise instead of throwing synchronously when recoveryFingerprint fails", async () => {
    const t = await connectionTestContext();
    const manager = t.manager();
    vi.stubEnv("R03_17_MISSING_CWD_ENV", undefined);
    const config: McpConfig = {
      mcpServers: {
        demo: {
          command: "node",
          cwd: "${R03_17_MISSING_CWD_ENV}/subdir",
        },
      },
    };

    await expect(
      withSessionRecovery({ manager, config }, "demo", async () => "ok"),
    ).rejects.toThrow(/R03_17_MISSING_CWD_ENV/);
  });
});
