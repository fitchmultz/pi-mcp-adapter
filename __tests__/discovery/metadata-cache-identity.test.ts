import { afterEach, describe, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import { computeServerHash, isServerCacheValid, type MetadataCache } from "../../metadata-cache.ts";
import type { McpConfig, ServerEntry } from "../../types.ts";
import { resolvePinnedTools } from "../fixtures/pinned-tools.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("metadata cache identity", () => {
  it.each([
    {
      name: "URL",
      configured: { url: "${MCP_HASH_VALUE}" },
      resolved: (value: string) => ({ url: value }),
      values: ["https://one.example.test/mcp", "https://two.example.test/mcp"],
    },
    {
      name: "working directory",
      configured: { command: "node", cwd: "${MCP_HASH_VALUE}/server" },
      resolved: (value: string) => ({ command: "node", cwd: `${value}/server` }),
      values: ["/tmp/one", "/tmp/two"],
    },
    {
      name: "environment",
      configured: { command: "node", env: { DATA_DIR: "${MCP_HASH_VALUE}" } },
      resolved: (value: string) => ({ command: "node", env: { DATA_DIR: value } }),
      values: ["one", "two"],
    },
    {
      name: "header",
      configured: { url: "https://example.test/mcp", headers: { "x-root": "$env:MCP_HASH_VALUE" } },
      resolved: (value: string) => ({
        url: "https://example.test/mcp",
        headers: { "x-root": value },
      }),
      values: ["one", "two"],
    },
    {
      name: "bearer token environment name",
      configured: {
        url: "https://example.test/mcp",
        auth: "bearer",
        bearerTokenEnv: "MCP_HASH_VALUE",
      },
      resolved: (value: string): ServerEntry => ({
        url: "https://example.test/mcp",
        auth: "bearer",
        bearerTokenEnv: "MCP_HASH_VALUE",
        bearerToken: value,
      }),
      values: ["one", "two"],
    },
    {
      name: "interpolated bearer token",
      configured: {
        url: "https://example.test/mcp",
        auth: "bearer",
        bearerToken: "${MCP_HASH_VALUE}",
      },
      resolved: (value: string): ServerEntry => ({
        url: "https://example.test/mcp",
        auth: "bearer",
        bearerToken: value,
      }),
      values: ["one", "two"],
    },
    {
      name: "OAuth secret",
      configured: {
        url: "https://example.test/mcp",
        auth: "oauth",
        oauth: { clientId: "client", clientSecret: "${MCP_HASH_VALUE}" },
      },
      resolved: (value: string): ServerEntry => ({
        url: "https://example.test/mcp",
        auth: "oauth",
        oauth: { clientId: "client", clientSecret: value },
      }),
      values: ["one", "two"],
    },
  ] satisfies {
    name: string;
    configured: ServerEntry;
    resolved: (value: string) => ServerEntry;
    values: [string, string];
  }[])(
    "validates cache entries against the resolved $name",
    ({ configured, resolved, values: [first, second] }) => {
      vi.stubEnv("MCP_HASH_VALUE", first);
      const entry = {
        configHash: computeServerHash(resolved(first)),
        cachedAt: Date.now(),
        tools: [],
        resources: [],
      };
      expect(isServerCacheValid(entry, configured)).toBe(true);
      vi.stubEnv("MCP_HASH_VALUE", second);
      expect(isServerCacheValid(entry, configured)).toBe(false);
    },
  );

  it("uses the expanded home directory when identifying stdio catalogs", () => {
    expect(computeServerHash({ command: "node", cwd: "~/server" })).toBe(
      computeServerHash({ command: "node", cwd: join(homedir(), "server") }),
    );
  });

  it("keeps OAuth cache identity stable across key order but changes it with the scope or policy", () => {
    const base: ServerEntry = {
      url: "https://example.test/mcp",
      auth: "oauth",
      oauth: { clientId: "client", scope: "read" },
    };
    const hash = computeServerHash(base);
    expect(computeServerHash({ ...base, oauth: { scope: "read", clientId: "client" } })).toBe(hash);
    expect(
      computeServerHash({ ...base, oauth: { clientId: "client", scope: "read write" } }),
    ).not.toBe(hash);
    expect(computeServerHash({ ...base, oauth: false })).not.toBe(hash);
  });

  it("skips cached direct tools when URL placeholders are missing", async () => {
    vi.stubEnv("MCP_HASH_URL", "remote.example.test");
    const definition = { url: "https://${MCP_HASH_URL}/mcp" };
    const config: McpConfig = {
      settings: { directTools: true },
      mcpServers: { remote: definition },
    };
    const cache: MetadataCache = {
      version: 2,
      servers: {
        remote: {
          configHash: computeServerHash(definition),
          cachedAt: Date.now(),
          tools: [{ name: "search", inputSchema: { type: "object" } }],
          resources: [],
        },
      },
    };

    expect(await resolvePinnedTools(config, cache, "server")).toMatchObject([
      { originalName: "search" },
    ]);
    vi.stubEnv("MCP_HASH_URL", undefined);
    expect(await resolvePinnedTools(config, cache, "server")).toEqual([]);
  });
});
