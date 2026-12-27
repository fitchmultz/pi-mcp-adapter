import type { Client } from "@modelcontextprotocol/client";

export interface ToolSnapshotStamp {
  fetchedAt: number;
  monotonicAt: number;
  authContextHash: string | undefined;
}

export interface ToolCatalogSnapshot extends ToolSnapshotStamp {
  result: Awaited<ReturnType<Client["listTools"]>>;
}

// Capture both clocks at receipt, before slower sibling catalogs finish discovery.
export function toolSnapshotStamp(authContextHash: string | undefined): ToolSnapshotStamp {
  return { fetchedAt: Date.now(), monotonicAt: performance.now(), authContextHash };
}
