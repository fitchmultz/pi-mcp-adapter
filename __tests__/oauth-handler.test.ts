import { describe, expect, it, vi } from "vitest";
import { McpServerManager } from "../server-manager.ts";

const definition = { command: "npx", args: ["mcp-remote", "https://server/mcp", "8787"] };

describe("stdio OAuth callback port gate", () => {
  it("serializes two connections across managers", async () => {
    const firstFactory = new McpServerManager()["factory"];
    const secondFactory = new McpServerManager()["factory"];
    const first = Promise.withResolvers<undefined>();
    const runSecond = vi.fn<() => Promise<string>>().mockResolvedValue("second");

    const active = firstFactory["withStdioCallbackPortGate"](
      definition,
      undefined,
      () => first.promise,
    );
    const queued = secondFactory["withStdioCallbackPortGate"](definition, undefined, runSecond);
    expect.soft(runSecond).not.toHaveBeenCalled();

    first.resolve(undefined);
    await active;
    await expect(queued).resolves.toBe("second");
    expect(runSecond).toHaveBeenCalledOnce();
  });

  it("rejects an aborted middle waiter before the active connection releases the port", async () => {
    const factory = new McpServerManager()["factory"];
    const first = Promise.withResolvers<undefined>();
    const controller = new AbortController();
    const runMiddle = vi.fn<() => Promise<string>>().mockResolvedValue("middle");
    const runLast = vi.fn<() => Promise<string>>().mockResolvedValue("last");

    const active = factory["withStdioCallbackPortGate"](definition, undefined, () => first.promise);
    const middle = factory["withStdioCallbackPortGate"](definition, controller.signal, runMiddle);
    const last = factory["withStdioCallbackPortGate"](definition, undefined, runLast);

    controller.abort("queued connection cancelled");
    await expect(middle).rejects.toThrow("queued connection cancelled");
    expect.soft(runMiddle).not.toHaveBeenCalled();
    expect.soft(runLast).not.toHaveBeenCalled();

    first.resolve(undefined);
    await active;
    await expect(last).resolves.toBe("last");
    expect(runLast).toHaveBeenCalledOnce();
  });

  it("admits a new holder after repeated overlapping connections drain", async () => {
    const factory = new McpServerManager()["factory"];
    const initial = Promise.withResolvers<undefined>();
    let release = initial.resolve;
    let connection = factory["withStdioCallbackPortGate"](
      definition,
      undefined,
      () => initial.promise,
    );

    for (let index = 0; index < 10; index++) {
      const next = Promise.withResolvers<undefined>();
      const runNext = vi.fn<() => Promise<undefined>>(() => next.promise);
      const queued = factory["withStdioCallbackPortGate"](definition, undefined, runNext);
      expect.soft(runNext).not.toHaveBeenCalled();
      release(undefined);
      await connection;
      connection = queued;
      release = next.resolve;
    }
    release(undefined);
    await connection;

    const runFresh = vi.fn<() => Promise<string>>().mockResolvedValue("fresh");
    const fresh = factory["withStdioCallbackPortGate"](definition, undefined, runFresh);
    expect(runFresh).toHaveBeenCalledOnce();
    await expect(fresh).resolves.toBe("fresh");
  });
});
