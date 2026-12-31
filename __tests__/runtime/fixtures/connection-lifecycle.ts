import type { Transport } from "@modelcontextprotocol/client";
import { vi } from "vitest";
import { protocolClientOptions } from "../../../config-protocol.ts";
import { ConnectionLifecycle } from "../../../connection-lifecycle.ts";
import * as runtime from "../../../connection-runtime.ts";
import type { ServerConnection } from "../../../server-connection.ts";
import type { ConnectionTestContext } from "./connection-test-context.ts";

export function managedClient(t: ConnectionTestContext): runtime.ManagedClient {
  const client = new runtime.ManagedClient(
    { name: "http-lifecycle", version: "1" },
    protocolClientOptions("2026-07-28"),
  );
  t.defer(() => client.close());
  return client;
}

export function lifecycleFor(
  t: ConnectionTestContext,
  create: ConstructorParameters<typeof ConnectionLifecycle>[0],
  callbacks: Partial<ConstructorParameters<typeof ConnectionLifecycle>[2]> = {},
): ConnectionLifecycle {
  const lifecycle = new ConnectionLifecycle(create, () => undefined, {
    publish: () => undefined,
    activate: () => undefined,
    cancelSkillDiscovery: () => undefined,
    close: () => undefined,
    closeAll: () => undefined,
    invalidatePrior: () => undefined,
    ...callbacks,
  });
  t.defer(() => lifecycle.closeAll());
  return lifecycle;
}

export function connectionFor(
  client: runtime.ManagedClient,
  transport: Transport,
): ServerConnection {
  return {
    client,
    transport,
    definition: { url: "http://127.0.0.1/mcp" },
    tools: [],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    lastUsedAt: 0,
    status: "connected",
  };
}

export function unstartedTransport(): Transport {
  return new runtime.StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"));
}

export async function listenOn(
  client: runtime.ManagedClient,
  url: string,
): Promise<ServerConnection> {
  const transport = new runtime.StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  return connectionFor(client, transport);
}

/** Abort exactly after abortable has accepted fulfillment, before its caller resumes. */
export function abortAtSettlement(controller: AbortController, reason: Error): void {
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  vi.spyOn(controller.signal, "removeEventListener").mockImplementationOnce((...args) => {
    remove(...args);
    controller.abort(reason);
  });
}

export function observeRejection(operation: Promise<unknown>): Promise<unknown> {
  return operation.then(
    () => undefined,
    (error: unknown) => error,
  );
}
