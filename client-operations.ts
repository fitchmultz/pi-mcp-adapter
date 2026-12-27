import type { Client } from "@modelcontextprotocol/client";

export type ClientOperation =
  | "request/refresh"
  | "sampling callback"
  | "elicitation callback"
  | "subscription";
export const clientOperations = new WeakMap<Client, Map<Promise<unknown>, ClientOperation>>();

export function drainClientCallbacks(client: Client): Promise<void> {
  return drainClientOperations(client, "callbacks");
}

/** One deadline across all batches, including work created by a settling request. */
export async function drainClientOperations(
  client: Client,
  mode: "release" | "retire" | "callbacks" | "shutdown",
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<false>((resolve) => {
    // Passive ownership tracking must outlive any deadline on an explicit close.
    if (mode !== "release") {
      timer = setTimeout(() => resolve(false), 30_000);
    }
  });
  try {
    for (;;) {
      const pending = [...(clientOperations.get(client) ?? [])]
        .filter(([, kind]) => {
          if (mode === "callbacks") {
            return kind === "sampling callback" || kind === "elicitation callback";
          }
          return mode !== "retire" || kind !== "subscription";
        })
        .map(([operation]) => operation);
      if (pending.length === 0) {
        return;
      }
      if ((await Promise.race([Promise.allSettled(pending), deadline])) !== false) {
        continue;
      }
      if (mode === "retire") {
        return; // Close the transport to interrupt a stuck RPC.
      }
      throw new Error(`MCP ${mode} timed out draining ${pending.length} pending operation(s)`);
    }
  } finally {
    clearTimeout(timer);
  }
}
