import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { abortable } from "../../abort.ts";
import { ConnectionCatalogs } from "../../connection-catalogs.ts";
import { populateConnectionCatalogs } from "../../connection-discovery.ts";
import { ConnectionDisposal } from "../../connection-disposal.ts";
import { ConnectionHandshake } from "../../connection-handshake.ts";
import type { ConnectionLifecycle } from "../../connection-lifecycle.ts";
import * as runtime from "../../connection-runtime.ts";
import { ConnectionSecrets } from "../../connection-secrets.ts";
import { attachStdioDiagnostics, StdioDiagnostics } from "../../connection-stdio.ts";
import type { ServerConnection } from "../../server-connection.ts";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";
import {
  abortAtSettlement,
  connectionFor,
  lifecycleFor,
  listenOn,
  managedClient,
  observeRejection,
  unstartedTransport,
} from "./fixtures/connection-lifecycle.ts";

describe("connection settlement", () => {
  it.each([undefined, new Error("transport close failed")])(
    "reports abort racing successful native connect (close error: %s)",
    async (cleanupError) => {
      const t = await connectionTestContext();
      const fixture = await t.wire();
      const client = managedClient(t);
      const transport = new runtime.StreamableHTTPClientTransport(new URL(fixture.url));
      if (cleanupError) {
        vi.spyOn(transport, "close").mockRejectedValueOnce(cleanupError);
      }
      const abort = new AbortController();
      const reason = new Error("abort at connect fulfillment");
      abortAtSettlement(abort, reason);
      const result = new ConnectionHandshake(client, transport, undefined, abort.signal).run();
      expect(await observeRejection(result)).toMatchObject({
        message: cleanupError ? "MCP connection abort cleanup failed" : reason.message,
        ...(cleanupError ? { errors: [reason, cleanupError], cause: cleanupError } : {}),
      });
    },
  );

  it("reports close, trace, and drain failures, detaches stderr, and releases the transport on retry", async () => {
    const t = await connectionTestContext();
    const fixture = await t.wire();
    const client = managedClient(t);
    const connection = await listenOn(client, fixture.url);
    const closeError = new Error("transport close failed");
    vi.spyOn(connection.transport, "close").mockRejectedValueOnce(closeError);
    const traceError = new Error("trace flush failed");
    const flushTrace = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    flushTrace.mockRejectedValueOnce(traceError);
    const disposal = new ConnectionDisposal(flushTrace);

    const stderr = new PassThrough();
    const diagnostics = new StdioDiagnostics();
    diagnostics.attach(stderr);
    attachStdioDiagnostics(connection, diagnostics);
    expect(stderr.listenerCount("data")).toBe(1);

    vi.useFakeTimers();
    const gate = Promise.withResolvers<undefined>();
    const callback = client.ownCallback("sampling callback", () => gate.promise);
    const failure = observeRejection(disposal.dispose(connection));
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      const error = await failure;
      assert(error instanceof AggregateError);
      const errors: unknown[] = error.errors;
      expect(errors).toHaveLength(3);
      expect(errors.slice(0, 2)).toEqual([closeError, traceError]);
      expect(errors[2]).toHaveProperty(
        "message",
        "MCP callbacks timed out draining 1 pending operation(s)",
      );
      expect(stderr.listenerCount("data")).toBe(0);
      expect(client.transport).toBe(connection.transport);

      gate.resolve(undefined);
      await callback;
      await expect(disposal.dispose(connection)).resolves.toBeUndefined();
      expect(client.transport).toBeUndefined();
    } finally {
      gate.resolve(undefined);
      await callback;
      stderr.destroy();
    }
  });

  it("reports each unfinished client then drains settled requests", async () => {
    const t = await connectionTestContext();
    vi.useFakeTimers();
    const disposal = new ConnectionDisposal(() => undefined);
    const fulfilled = managedClient(t);
    const first = managedClient(t);
    const second = managedClient(t);
    for (const client of [fulfilled, first, second]) {
      disposal.own(client);
    }
    const pending = Promise.withResolvers<undefined>();
    const drains = [first, second].map((client) => client.ownNative(() => pending.promise));
    const rejected = observeRejection(disposal.drain());
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await rejected).toMatchObject({
        errors: [
          expect.objectContaining({
            message: "MCP shutdown timed out draining 1 pending operation(s)",
          }),
          expect.objectContaining({
            message: "MCP shutdown timed out draining 1 pending operation(s)",
          }),
        ],
      });
      pending.resolve(undefined);
      await Promise.all(drains);
      await expect(disposal.drain()).resolves.toBeUndefined();
    } finally {
      pending.resolve(undefined);
    }
  });
  it("leaves a settled shared attempt alive when its last caller aborts on fulfillment", async () => {
    const t = await connectionTestContext();
    const connection = connectionFor(managedClient(t), unstartedTransport());
    const signals: Array<AbortSignal | undefined> = [];
    const lifecycle = lifecycleFor(t, (_name, _definition, signal) => {
      signals.push(signal);
      return Promise.resolve(connection);
    });
    const caller = new AbortController();
    abortAtSettlement(caller, new Error("caller finished"));
    await expect(lifecycle.connect("remote", connection.definition, caller.signal)).resolves.toBe(
      connection,
    );
    expect(caller.signal.aborted).toBe(true);
    expect(requireValue(signals[0]).aborted).toBe(false);
  });

  it.each(["aborted runtime", "stopped lifecycle"])(
    "discards an unpublished factory result for a %s",
    async (kind) => {
      const t = await connectionTestContext();
      const client = managedClient(t);
      const connection = connectionFor(client, unstartedTransport());
      const ready = Promise.withResolvers<ServerConnection>();
      const published = vi.fn<(connection: ServerConnection) => void>();
      const lifecycle = lifecycleFor(t, () => ready.promise, { publish: published });
      const owner = new AbortController();
      const reason = new Error("runtime ended");
      lifecycle.runtimeSignal = owner.signal;
      const close = vi.spyOn(client, "close");
      const opening = lifecycle.connect("remote", connection.definition);
      const rejected = observeRejection(opening);
      ready.resolve(connection);
      if (kind === "aborted runtime") {
        owner.abort(reason);
      } else {
        lifecycle.stopped = true;
      }
      try {
        expect(await rejected).toMatchObject({
          message:
            kind === "aborted runtime"
              ? "runtime ended"
              : "MCP connection for remote was closed while connecting",
        });
      } finally {
        await setImmediate();
      }
      expect(close).toHaveBeenCalledOnce();
      expect(published).not.toHaveBeenCalled();
      expect(lifecycle.getConnection("remote")).toBeUndefined();
    },
  );

  it("upgrades a pending idle close to explicit disconnect", async () => {
    const t = await connectionTestContext();
    const connection = connectionFor(managedClient(t), unstartedTransport());
    const closed = vi.fn<ConstructorParameters<typeof ConnectionLifecycle>[2]["close"]>();
    const lifecycle = lifecycleFor(t, () => Promise.resolve(connection), { close: closed });
    await lifecycle.connect("remote", connection.definition);
    const idle = lifecycle.close("remote", "idle");
    const disconnect = lifecycle.close("remote");
    await Promise.all([idle, disconnect]);
    expect(closed.mock.calls).toEqual([
      ["remote", "idle"],
      ["remote", "disconnect"],
    ]);
  });

  it("caches a completed shell secret when the caller aborts at fulfillment", async () => {
    const t = await connectionTestContext();
    const counter = join(t.directory, "secret-count");
    const command = `!printf x >> '${counter}'; printf token`;
    const secrets = new ConnectionSecrets("test");
    const caller = new AbortController();
    abortAtSettlement(caller, new Error("caller finished"));
    await expect(secrets.resolve(command, "first", caller.signal)).resolves.toBe("token");
    expect(caller.signal.aborted).toBe(true);
    await expect(secrets.resolve(command, "cached")).resolves.toBe("token");
    expect(await readFile(counter, "utf8")).toBe("x");
  });

  it.each(["resources/list", "resources/templates/list", "prompts/list"])(
    "records %s startup eviction only for the tracked partition",
    (method) => {
      const catalogs = new ConnectionCatalogs();
      const key = { method, partition: "private" };
      const invalidated = () =>
        method === "prompts/list"
          ? catalogs.startupPromptsInvalidated
          : catalogs.startupResourcesInvalidated;
      catalogs.set(key, { value: "{}" });
      catalogs.delete({ method, partition: "public" });
      expect(invalidated()).toBe(false);
      catalogs.delete(key);
      expect(invalidated()).toBe(true);
    },
  );

  it("invalidates tools once across native partitions and clears the snapshot", () => {
    const catalogs = new ConnectionCatalogs();
    const key = { method: "tools/list", partition: "private" };
    catalogs.set(key, { value: '{"tools":[]}' });
    const invalidate = vi.fn<() => void>();
    catalogs.invalidateTools = invalidate;
    catalogs.delete(key);
    catalogs.delete({ method: "tools/list", partition: "public" });
    expect(invalidate).toHaveBeenCalledOnce();
    catalogs.delete(key);
    catalogs.delete({ method: "tools/list", partition: "public" });
    expect(invalidate).toHaveBeenCalledTimes(2);
    catalogs.set(key, { value: '{"tools":[]}' });
    expect(catalogs.tools()).toBeDefined();
    catalogs.clear();
    expect(catalogs.tools()).toBeUndefined();
  });

  it.each([
    ["listTools", new Error("tools failed")],
    ["listTools", new runtime.UnauthorizedError()],
    ["listResources", new runtime.InsufficientScopeError({ requiredScope: "read" })],
    ["listResourceTemplates", new runtime.UnauthorizedError()],
    ["listPrompts", new runtime.UnauthorizedError()],
  ] as const)(
    "aborts the remaining catalog fetchers on a fatal %s failure (%s)",
    async (failed, error) => {
      const t = await connectionTestContext();
      const client = managedClient(t);
      const connection = connectionFor(client, unstartedTransport());
      vi.spyOn(client, "getServerCapabilities").mockReturnValue({
        tools: {},
        prompts: {},
        resources: {},
      });
      const seen: AbortSignal[] = [];
      const release = new AbortController();
      const hold = (_: unknown, options?: { signal?: AbortSignal | undefined }): Promise<never> => {
        const signal = requireValue(options?.signal);
        seen.push(signal);
        return abortable(new Promise<never>(() => {}), AbortSignal.any([signal, release.signal]));
      };
      if (failed !== "listTools") {
        vi.spyOn(client, "listTools").mockImplementation(hold);
      }
      if (failed !== "listResources") {
        vi.spyOn(client, "listResources").mockImplementation(hold);
      }
      if (failed !== "listResourceTemplates") {
        vi.spyOn(client, "listResourceTemplates").mockImplementation(hold);
      }
      if (failed !== "listPrompts") {
        vi.spyOn(client, "listPrompts").mockImplementation(hold);
      }
      vi.spyOn(client, failed).mockRejectedValueOnce(error);
      const catalogs = populateConnectionCatalogs({
        client,
        connection,
        requestOptions: undefined,
        signal: undefined,
        isOAuthChallenge: runtime.isOAuthChallenge,
        getAuthError: () => undefined,
        authContext: () => undefined,
      });
      const outcome = catalogs.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      try {
        await expect.poll(() => seen.filter((signal) => signal.reason === error)).toHaveLength(3);
        await expect(outcome).resolves.toBe(error);
        expect(connection.toolsFetchedAt).toBeUndefined();
      } finally {
        release.abort();
        await outcome;
      }
    },
  );
});
