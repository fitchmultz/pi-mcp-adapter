import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { serializeMessage } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fixtureRoot, frame } from "./fixtures/stdio-test-support.ts";

beforeEach(() => vi.resetModules());
afterEach(() => vi.doUnmock("node:net"));

async function unixSockets() {
  const path = join(fixtureRoot(), "mcp.sock");
  const server = createServer({ allowHalfOpen: true });
  const peers = new Set<Socket>();
  server.on("connection", (socket) => peers.add(socket));
  onTestFinished(async () => {
    for (const peer of peers) {
      peer.destroy();
    }
    await new Promise<void>((done) => {
      server.close(() => done());
    });
  });
  const listening = once(server, "listening");
  server.listen(path);
  await listening;
  const { UnixSocketClientTransport } = await import("../../unix-socket-transport.ts");
  const transport = new UnixSocketClientTransport(path);
  const accept = () =>
    new Promise<Socket>((done) => {
      server.once("connection", done);
    });
  const connect = async () => {
    const accepted = accept();
    await transport.start();
    return accepted;
  };
  return { transport, connect, accept };
}

describe.skipIf(process.platform === "win32")("Unix transport lifecycle", () => {
  it("ignores data and errors from the socket once close begins", async () => {
    let client: Socket | undefined;
    vi.doMock("node:net", () => ({
      createConnection: (path: string) => {
        client = createConnection(path);
        return client;
      },
    }));
    const { transport, connect } = await unixSockets();
    const onerror = vi.fn<(error: Error) => void>();
    const onmessage = vi.fn<(message: unknown) => void>();
    Object.assign(transport, { onerror, onmessage });
    const peer = await connect();
    assert(client !== undefined);
    const closing = transport.close();
    client.emit("data", Buffer.from(serializeMessage(frame("retired"))));
    client.emit("error", new Error("retired"));
    peer.end();
    await closing;
    expect(onmessage).not.toHaveBeenCalled();
    expect(onerror).not.toHaveBeenCalled();
  });

  it("shares pending close, blocks restart until close, and starts with a fresh frame buffer", async () => {
    const { transport, connect } = await unixSockets();
    const onclose = vi.fn<() => void>();
    const onmessage = vi.fn<(message: unknown) => void>();
    Object.assign(transport, { onclose, onmessage });
    const peer = await connect();
    peer.write(`${serializeMessage(frame("first"))}{"jsonrpc":`);
    await expect.poll(() => onmessage.mock.calls.length).toBe(1);
    const closing = transport.close();
    expect(transport.close()).toBe(closing);
    await expect(transport.start()).rejects.toThrow(/already started|closing/i);
    expect(onclose).not.toHaveBeenCalled();
    peer.end();
    await closing;
    expect(onclose).toHaveBeenCalledOnce();

    const nextPeer = await connect();
    nextPeer.end(serializeMessage(frame("second")));
    await expect.poll(() => onclose.mock.calls.length).toBe(2);
    expect(onmessage.mock.calls.map(([message]: unknown[]) => message)).toEqual([
      frame("first"),
      frame("second"),
    ]);
  });

  it("can start again synchronously inside the explicit close callback", async () => {
    const { transport, connect, accept } = await unixSockets();
    const peer = await connect();
    const accepted = accept();
    let restarted: Promise<void> | undefined;
    const onmessage = vi.fn<(message: unknown) => void>();
    Object.assign(transport, {
      onclose() {
        if (restarted === undefined) {
          restarted = transport.start();
          restarted.catch(() => undefined);
        }
      },
      onmessage,
    });
    const closing = transport.close();
    peer.end();
    await closing;
    assert(restarted !== undefined);
    await expect(restarted).resolves.toBeUndefined();

    const replacement = await accepted;
    replacement.end(serializeMessage(frame("replacement")));
    await expect.poll(() => onmessage.mock.calls).toEqual([[frame("replacement")]]);
  });

  it("reports a consumer error and keeps draining frames without disconnecting", async () => {
    const { transport, connect } = await unixSockets();
    const error = new Error("consumer failed");
    const onerror = vi.fn<(error: Error) => void>();
    const onmessage = vi.fn<(message: unknown) => void>().mockImplementationOnce(() => {
      throw error;
    });
    Object.assign(transport, { onerror, onmessage });
    const peer = await connect();
    peer.write(serializeMessage(frame("first")) + serializeMessage(frame("second")));
    await expect.poll(() => onmessage.mock.calls.length).toBe(2);
    expect(onerror).toHaveBeenCalledExactlyOnceWith(error);
    const echoed = once(peer, "data");
    await transport.send(frame("third"));
    const data: unknown[] = await echoed;
    expect(data[0]).toEqual(Buffer.from(serializeMessage(frame("third"))));
  });

  it.each([
    { final: JSON.stringify(frame("last")), expected: [frame("first"), frame("last"), "close"] },
    { final: '{"jsonrpc":', expected: [frame("first"), "close"] },
    { final: '{"invalid":true}', expected: [frame("first"), "close"] },
  ])(
    "drains valid unterminated frames before close and ignores $final when invalid",
    async ({ final, expected }) => {
      const { transport, connect } = await unixSockets();
      const events: unknown[] = [];
      const onerror = vi.fn<(error: Error) => void>();
      Object.assign(transport, {
        onmessage: (message: unknown) => events.push(message),
        onclose: () => events.push("close"),
        onerror,
      });
      const peer = await connect();
      peer.end(serializeMessage(frame("first")) + final);
      await expect.poll(() => events.at(-1)).toBe("close");
      expect(events).toEqual(expected);
      expect(onerror).not.toHaveBeenCalled();
    },
  );
});
