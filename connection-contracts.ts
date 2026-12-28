import type { Transport } from "@modelcontextprotocol/client";
import type { ServerConnection } from "./server-connection.ts";
import type { ServerEntry } from "./types.ts";

export interface McpStdioTransportFactoryInput {
  readonly serverName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly envOverrides?: Record<string, string>;
  readonly definition: ServerEntry;
  readonly signal?: AbortSignal;
  readonly onStderr?: (chunk: string) => void;
}

export interface McpTransportFactoryHooks {
  readonly fetch?: typeof globalThis.fetch;
  readonly createStdioTransport?: (
    input: McpStdioTransportFactoryInput,
  ) => Promise<Transport> | Transport;
}

export interface CommittedResourceTemplatesInput {
  readonly serverName: string;
  readonly connection: ServerConnection;
  readonly generation: number;
  readonly templates: NonNullable<ServerConnection["resourceTemplates"]>;
}
