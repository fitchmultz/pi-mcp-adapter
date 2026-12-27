import { InMemoryResponseCacheStore, type CacheKey } from "@modelcontextprotocol/client";
import {
  ListToolsResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
  ListPromptsResultSchema,
} from "@modelcontextprotocol/core";

import { roundTripsThroughJson } from "./mcp-output-values.ts";

/** Read only catalogs the native SDK accepted into its generation-guarded cache. */
export class ConnectionCatalogs extends InMemoryResponseCacheStore {
  private readonly keys = new Map<string, CacheKey>();

  override set(...args: Parameters<InMemoryResponseCacheStore["set"]>): number {
    const stamp = super.set(...args);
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

  tools(
    discovered?: readonly unknown[],
  ): ReturnType<typeof ListToolsResultSchema.parse>["tools"] | undefined {
    const value = this.read("tools/list", discovered ? { tools: discovered } : undefined);
    return value === undefined ? undefined : ListToolsResultSchema.parse(value).tools;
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
