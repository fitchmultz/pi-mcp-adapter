import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { isServerDisabled } from "./config-protocol.ts";
import type { McpConfig } from "./config-types.ts";
import type {
  DurableContentBlock,
  DurableJsonValue,
  DurableToolExecutionResult,
} from "./durable-types.ts";
import { asObjectRecord } from "./mcp-output-values.ts";
import { paginate } from "./search-ranking.ts";
import type { McpPrompt, McpResource, McpResourceTemplate } from "./types.ts";

export function ensurePrivateOutputDirectory(dir: string, owned = false): string {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (owned && process.platform !== "win32") {
    const trimmed = dir.replace(/\/+$/, "");
    const normalized = trimmed === "" ? "/" : trimmed;
    let fd: number | undefined;
    try {
      fd = openSync(normalized, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const stats = fstatSync(fd);
      if ((stats.mode & 0o777) !== 0o700) {
        fchmodSync(fd, 0o700);
      }
    } catch {
      // Best-effort permission tightening on non-POSIX mounts or symlinks.
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }
  }
  return dir;
}

export function toStrictJsonValue(value: unknown): DurableJsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toStrictJsonValue(item));
  }
  const record = asObjectRecord(value);
  if (record) {
    const entries: Array<[string, DurableJsonValue]> = [];
    for (const [key, entry] of Object.entries(record)) {
      if (entry !== undefined) {
        entries.push([key, toStrictJsonValue(entry)]);
      }
    }
    return Object.fromEntries(entries);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "symbol") {
    return value.description ?? "";
  }
  return null;
}

export function toDurableContentBlocks(
  blocks: readonly DurableContentBlock[],
): DurableContentBlock[] {
  const out: DurableContentBlock[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      out.push({ type: "text", text: block.text });
    } else {
      out.push({ type: "image", data: block.data, mimeType: block.mimeType });
    }
  }
  return out;
}

export function formatDurableResourcesPayload(
  views: ReadonlyArray<{
    readonly serverName: string;
    readonly resources: readonly McpResource[];
    readonly resourceTemplates: readonly McpResourceTemplate[];
  }>,
  server: string | undefined,
  templatesOnly: boolean,
  limit = 12,
  offset = 0,
): DurableToolExecutionResult {
  const matching = views.filter((view) => server === undefined || view.serverName === server);
  const resources = templatesOnly
    ? []
    : matching.flatMap((view) =>
        view.resources.map((resource) => ({
          server: view.serverName,
          uri: resource.uri,
          name: resource.name,
          description: resource.description ?? "",
        })),
      );
  const templates = matching.flatMap((view) =>
    view.resourceTemplates.map((template) => ({
      server: view.serverName,
      uriTemplate: template.uriTemplate,
      name: template.name,
      description: template.description ?? "",
    })),
  );
  const page = paginate([...resources, ...templates], offset, limit);
  const payload = {
    ...(templatesOnly ? {} : { resources: page.items.filter((item) => "uri" in item) }),
    resourceTemplates: page.items.filter((item) => "uriTemplate" in item),
    total: page.total,
    hasMore: page.hasMore,
    nextOffset: page.nextOffset,
  };
  return {
    output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

export function formatDurablePromptsPayload(
  config: McpConfig,
  server: string | undefined,
  getPrompts: (serverName: string) => readonly McpPrompt[],
  limit = 12,
  offset = 0,
): DurableToolExecutionResult {
  const prompts = Object.entries(config.mcpServers).flatMap(([name, definition]) => {
    if (isServerDisabled(definition) || (server !== undefined && server !== name)) {
      return [];
    }
    return getPrompts(name).map((prompt) => ({
      server: name,
      name: prompt.name,
      description: prompt.description ?? "",
      arguments: (prompt.arguments ?? []).map((argument) => {
        const mapped: { name: string; description?: string; required: boolean } = {
          name: argument.name,
          required: argument.required === true,
        };
        if (argument.description !== undefined) {
          mapped.description = argument.description;
        }
        return mapped;
      }),
    }));
  });
  const page = paginate(prompts, offset, limit);
  const payload = {
    prompts: page.items,
    total: page.total,
    hasMore: page.hasMore,
    nextOffset: page.nextOffset,
  };
  return {
    output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: { mode: "list-prompts", ...payload },
  };
}
