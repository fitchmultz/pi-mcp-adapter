import { InMemoryResponseCacheStore, type CacheKey } from "@modelcontextprotocol/client";
import {
  ListToolsResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
  ListPromptsResultSchema,
} from "@modelcontextprotocol/core";

import { roundTripsThroughJson } from "./mcp-output-values.ts";
import {
  toolSnapshotStamp,
  type ToolCatalogSnapshot,
  type ToolSnapshotStamp,
} from "./catalog-snapshot.ts";
import type { McpResource } from "./types.ts";

/** Read only catalogs the native SDK accepted into its generation-guarded cache. */
export class ConnectionCatalogs extends InMemoryResponseCacheStore {
  private readonly keys = new Map<string, CacheKey>();
  startupToolsInvalidated = false;
  startupResourcesInvalidated = false;
  startupResourcesPending: McpResource[] | undefined;
  startupPromptsInvalidated = false;
  invalidateTools?: () => void;
  authContext?: () => string | undefined;
  private toolSnapshot: { key: CacheKey; stamp: ToolSnapshotStamp } | undefined;

  override delete(key: CacheKey): void {
    super.delete(key);
    const tracked = this.keys.get(key.method);
    if (tracked && this.get(tracked)) {
      // The SDK also deletes from the other cache partition after an accepted write.
      return;
    }
    this.keys.delete(key.method);
    if (key.method === "tools/list") {
      this.recordToolsEviction(key);
    } else if (!this.invalidateTools) {
      if (key.method === "resources/list" || key.method === "resources/templates/list") {
        this.startupResourcesInvalidated = true;
      } else if (key.method === "prompts/list") {
        this.startupPromptsInvalidated = true;
      }
    }
  }

  private recordToolsEviction(key: CacheKey): void {
    // The last accepted key still identifies the partition whose next
    // eviction must fence an in-flight refresh before its new write.
    const previous = this.toolSnapshot?.key;
    if (
      previous &&
      ((previous.partition ?? "") !== (key.partition ?? "") ||
        (previous.params ?? "") !== (key.params ?? ""))
    ) {
      return;
    }
    if (this.invalidateTools) {
      this.invalidateTools();
    } else {
      this.startupToolsInvalidated = true;
    }
  }

  override clear(): void {
    super.clear();
    this.keys.clear();
    this.toolSnapshot = undefined;
  }

  override set(...args: Parameters<InMemoryResponseCacheStore["set"]>): number {
    const stamp = super.set(...args);
    if (args[0].method === "tools/list") {
      this.toolSnapshot = { key: args[0], stamp: toolSnapshotStamp(this.authContext?.()) };
    }
    if (
      ["tools/list", "resources/list", "resources/templates/list", "prompts/list"].includes(
        args[0].method,
      )
    ) {
      this.keys.set(args[0].method, args[0]);
    }
    return stamp;
  }

  private read(method: string, discovery?: Record<string, unknown>): unknown {
    const key = this.keys.get(method);
    const entry = key === undefined ? undefined : this.get(key);
    // A concurrent list_changed can supersede discovery before publish. Only reuse
    // SDK-validated descriptors when they encode to the exact accepted document.
    if (
      !entry ||
      (discovery && JSON.stringify(discovery) === entry.value && roundTripsThroughJson(discovery))
    ) {
      return undefined;
    }
    return JSON.parse(entry.value);
  }

  tools(discovered?: readonly unknown[]): ToolCatalogSnapshot | undefined {
    const value = this.read("tools/list", discovered ? { tools: discovered } : undefined);
    return value === undefined || !this.toolSnapshot
      ? undefined
      : { result: ListToolsResultSchema.parse(value), ...this.toolSnapshot.stamp };
  }

  resources(
    discovered?: readonly unknown[],
  ): ReturnType<typeof ListResourcesResultSchema.parse>["resources"] | undefined {
    const value = this.read("resources/list", discovered ? { resources: discovered } : undefined);
    return value === undefined ? undefined : ListResourcesResultSchema.parse(value).resources;
  }

  resourceTemplates(
    discovered?: readonly unknown[],
  ): ReturnType<typeof ListResourceTemplatesResultSchema.parse>["resourceTemplates"] | undefined {
    const value = this.read(
      "resources/templates/list",
      discovered ? { resourceTemplates: discovered } : undefined,
    );
    return value === undefined
      ? undefined
      : ListResourceTemplatesResultSchema.parse(value).resourceTemplates;
  }

  prompts(
    discovered?: readonly unknown[],
  ): ReturnType<typeof ListPromptsResultSchema.parse>["prompts"] | undefined {
    const value = this.read("prompts/list", discovered ? { prompts: discovered } : undefined);
    return value === undefined ? undefined : ListPromptsResultSchema.parse(value).prompts;
  }
}
