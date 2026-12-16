import { afterEach, describe, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildProxyDescription } from "../../direct-tools.ts";
import { resolvePinnedTools } from "../fixtures/pinned-tools.ts";
import {
  computeServerHash,
  getMissingConfiguredDirectToolServers,
  isServerCacheValid,
  type MetadataCache,
  reconstructToolMetadata,
} from "../../metadata-cache.ts";
import { buildToolMetadata } from "../../tool-metadata.ts";
import {
  DEFAULT_TOOL_PREFIX,
  MAX_PROVIDER_TOOL_NAME_LENGTH,
  formatPromptCommandName,
  formatToolName,
  getToolNameCandidates,
  resolveToolPrefix,
  type McpConfig,
  type ServerEntry,
} from "../../types.ts";
import { normalizeDirectToolInputSchema } from "../../utils.ts";

const originalHashEnv = {
  MCP_HASH_CWD: process.env.MCP_HASH_CWD,
  MCP_HASH_ENV: process.env.MCP_HASH_ENV,
  MCP_HASH_HEADER: process.env.MCP_HASH_HEADER,
  MCP_HASH_TOKEN: process.env.MCP_HASH_TOKEN,
  MCP_HASH_URL: process.env.MCP_HASH_URL,
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(originalHashEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe("formatToolName", () => {
  it("sanitizes dotted MCP tool names for every prefix mode", () => {
    expect(formatToolName("namespace.tool", "demo", "server")).toBe("demo_namespace_tool");
    expect(formatToolName("namespace.tool", "demo-mcp", "short")).toBe("demo_namespace_tool");
    expect(formatToolName("namespace.tool", "demo", "none")).toBe("namespace_tool");
    expect(formatToolName("namespace.tool", "demo-mcp", "mcp")).toBe(
      "mcp__demo_mcp__namespace_tool",
    );
  });
});

describe("buildProxyDescription", () => {
  it("documents the ui-messages action", () => {
    const config: McpConfig = {
      mcpServers: {
        demo: {
          command: "npx",
          args: ["-y", "demo-server"],
        },
      },
    };

    const description = buildProxyDescription(config);

    expect(description).toContain("ui-messages");
    expect(description).toContain("tool_search");
    expect(description).toContain("codemode");
    expect(description).toContain("read-result");
    expect(description).toContain("Configured servers: demo");
    expect(description).not.toContain("mcp_search");
  });

  it("lists enabled servers without requiring cached metadata or exposing filters", () => {
    const description = buildProxyDescription({
      mcpServers: {
        figma: { command: "figma", excludeTools: ["get_screenshot"] },
        disabled: { command: "disabled", disabled: true },
        docs: { url: "https://example.test/mcp" },
      },
    });

    expect(description).toContain("Configured servers: docs, figma.");
    expect(description).not.toContain("disabled");
    expect(description).not.toContain("get_screenshot");
  });

  it("keeps the description unchanged when connection credentials and URLs change", () => {
    const config: McpConfig = {
      mcpServers: {
        demo: {
          url: "https://example.test/mcp?session=old",
          headers: { Authorization: "Bearer old" },
        },
      },
    };
    const before = buildProxyDescription(config);
    config.mcpServers.demo = {
      url: "https://example.test/mcp?session=new",
      headers: { Authorization: "Bearer new" },
    };

    expect(buildProxyDescription(config)).toBe(before);
    expect(before).not.toContain("Bearer");
    expect(before).not.toContain("https://");
  });
});

describe("metadata cache hashing", () => {
  it("hashes interpolated URLs", () => {
    process.env.MCP_HASH_URL = "https://one.example.test/mcp";
    const first = computeServerHash({ url: "${MCP_HASH_URL}" });

    process.env.MCP_HASH_URL = "https://two.example.test/mcp";
    const second = computeServerHash({ url: "${MCP_HASH_URL}" });

    expect(first).not.toBe(second);
    expect(computeServerHash({ url: "${MCP_HASH_URL}" })).toBe(
      computeServerHash({ url: "https://two.example.test/mcp" }),
    );
  });

  it("does not hash URL placeholders with missing environment variables", () => {
    delete process.env.MCP_HASH_URL;

    expect(() => computeServerHash({ url: "https://${MCP_HASH_URL}/mcp" })).toThrow(
      "Missing environment variable in MCP server URL: MCP_HASH_URL",
    );
  });

  it("treats cached URL placeholders with missing environment variables as cache misses", () => {
    delete process.env.MCP_HASH_URL;

    expect(
      isServerCacheValid(
        {
          configHash: "cached",
          cachedAt: Date.now(),
          tools: [],
          resources: [],
        },
        { url: "https://${MCP_HASH_URL}/mcp" },
      ),
    ).toBe(false);
  });

  it("skips cached direct tools when URL placeholders are missing", async () => {
    delete process.env.MCP_HASH_URL;

    const config: McpConfig = {
      settings: { directTools: true },
      mcpServers: {
        remote: { url: "https://${MCP_HASH_URL}/mcp" },
      },
    };
    const cache: MetadataCache = {
      version: 1,
      servers: {
        remote: {
          configHash: "cached",
          cachedAt: Date.now(),
          tools: [{ name: "search", inputSchema: { type: "object" } }],
          resources: [],
        },
      },
    };

    expect(await resolvePinnedTools(config, cache, "server")).toEqual([]);
  });

  it("hashes interpolated cwd", () => {
    process.env.MCP_HASH_CWD = "/tmp/mcp-one";
    const first = computeServerHash({ command: "node", cwd: "${MCP_HASH_CWD}/server" });

    process.env.MCP_HASH_CWD = "/tmp/mcp-two";
    const second = computeServerHash({ command: "node", cwd: "${MCP_HASH_CWD}/server" });

    expect(first).not.toBe(second);
    expect(computeServerHash({ command: "node", cwd: "${MCP_HASH_CWD}/server" })).toBe(
      computeServerHash({ command: "node", cwd: "/tmp/mcp-two/server" }),
    );
  });

  it("hashes interpolated env values", () => {
    process.env.MCP_HASH_ENV = "/tmp/data-one";
    const first = computeServerHash({ command: "node", env: { DATA_DIR: "${MCP_HASH_ENV}" } });

    process.env.MCP_HASH_ENV = "/tmp/data-two";
    const second = computeServerHash({ command: "node", env: { DATA_DIR: "${MCP_HASH_ENV}" } });

    expect(first).not.toBe(second);
    expect(computeServerHash({ command: "node", env: { DATA_DIR: "${MCP_HASH_ENV}" } })).toBe(
      computeServerHash({ command: "node", env: { DATA_DIR: "/tmp/data-two" } }),
    );
  });

  it("hashes interpolated header values", () => {
    process.env.MCP_HASH_HEADER = "header-one";
    const first = computeServerHash({
      url: "https://example.test/mcp",
      headers: { "x-root": "$env:MCP_HASH_HEADER" },
    });

    process.env.MCP_HASH_HEADER = "header-two";
    const second = computeServerHash({
      url: "https://example.test/mcp",
      headers: { "x-root": "$env:MCP_HASH_HEADER" },
    });

    expect(first).not.toBe(second);
    expect(
      computeServerHash({
        url: "https://example.test/mcp",
        headers: { "x-root": "$env:MCP_HASH_HEADER" },
      }),
    ).toBe(
      computeServerHash({ url: "https://example.test/mcp", headers: { "x-root": "header-two" } }),
    );
  });

  it("hashes tilde cwd as the home directory", () => {
    expect(computeServerHash({ command: "node", cwd: "~/server" })).toBe(
      computeServerHash({ command: "node", cwd: join(homedir(), "server") }),
    );
  });

  it("hashes the effective bearerTokenEnv value", () => {
    process.env.MCP_HASH_TOKEN = "token-one";
    const first = computeServerHash({
      url: "https://example.test/mcp",
      auth: "bearer",
      bearerTokenEnv: "MCP_HASH_TOKEN",
    });

    process.env.MCP_HASH_TOKEN = "token-two";
    const second = computeServerHash({
      url: "https://example.test/mcp",
      auth: "bearer",
      bearerTokenEnv: "MCP_HASH_TOKEN",
    });

    expect(first).not.toBe(second);
    expect(
      computeServerHash({
        url: "https://example.test/mcp",
        auth: "bearer",
        bearerTokenEnv: "MCP_HASH_TOKEN",
      }),
    ).toBe(
      computeServerHash({
        url: "https://example.test/mcp",
        auth: "bearer",
        bearerToken: "token-two",
        bearerTokenEnv: "MCP_HASH_TOKEN",
      }),
    );
  });

  it("hashes interpolated bearerToken values", () => {
    process.env.MCP_HASH_TOKEN = "token-one";
    const first = computeServerHash({
      url: "https://example.test/mcp",
      auth: "bearer",
      bearerToken: "${MCP_HASH_TOKEN}",
    });

    process.env.MCP_HASH_TOKEN = "token-two";
    const second = computeServerHash({
      url: "https://example.test/mcp",
      auth: "bearer",
      bearerToken: "${MCP_HASH_TOKEN}",
    });

    expect(first).not.toBe(second);
    expect(
      computeServerHash({
        url: "https://example.test/mcp",
        auth: "bearer",
        bearerToken: "$env:MCP_HASH_TOKEN",
      }),
    ).toBe(
      computeServerHash({
        url: "https://example.test/mcp",
        auth: "bearer",
        bearerToken: "token-two",
      }),
    );
  });

  it("invalidates cached metadata when an interpolated bearerToken env value changes", () => {
    const definition = {
      url: "https://example.test/mcp",
      auth: "bearer" as const,
      bearerToken: "${MCP_HASH_TOKEN}",
    };
    process.env.MCP_HASH_TOKEN = "token-one";
    const entry = {
      configHash: computeServerHash(definition),
      cachedAt: Date.now(),
      tools: [],
      resources: [],
    };

    expect(isServerCacheValid(entry, definition)).toBe(true);

    process.env.MCP_HASH_TOKEN = "token-two";

    expect(isServerCacheValid(entry, definition)).toBe(false);
  });
});

describe("direct tool metadata bootstrap", () => {
  it("includes env-selected servers without config-level direct tool settings", () => {
    const config = {
      mcpServers: {
        selected: { command: "selected-server" },
        cached: { command: "cached-server" },
        other: { command: "other-server" },
        disabled: { command: "disabled-server", disabled: true },
      },
    } satisfies McpConfig;
    const cache: MetadataCache = {
      version: 1,
      servers: {
        cached: {
          configHash: computeServerHash(config.mcpServers.cached),
          cachedAt: Date.now(),
          tools: [],
          resources: [],
        },
      },
    };

    expect(
      getMissingConfiguredDirectToolServers(config, cache, [
        "selected/search",
        "cached",
        "disabled",
      ]),
    ).toEqual(["selected"]);
  });
});

describe("excludeTools filtering", () => {
  it("filters excluded tools without hiding model resources, while excluding ui:// app bundles", () => {
    const definition = {
      command: "npx",
      args: ["-y", "figma"],
      excludeTools: ["figma_get_screenshot", "read_spec"],
    };

    const { metadata } = buildToolMetadata({
      tools: [
        { name: "get_screenshot", description: "Screenshot", inputSchema: { type: "object" } },
        { name: "get_nodes", description: "Nodes", inputSchema: { type: "object" } },
      ],
      resources: [
        { name: "figjam", uri: "ui://figjam", description: "FigJam App" },
        { name: "spec", uri: "figma://spec", description: "Spec" },
      ],
      definition,
      serverName: "figma",
      prefix: "server",
    });

    expect(metadata.map((tool) => tool.name)).toEqual(["figma_get_nodes", "figma_read_spec"]);

    const reconstructed = reconstructToolMetadata(
      "figma",
      {
        configHash: computeServerHash(definition),
        cachedAt: Date.now(),
        tools: [
          { name: "get_screenshot", description: "Screenshot", inputSchema: { type: "object" } },
          { name: "get_nodes", description: "Nodes", inputSchema: { type: "object" } },
        ],
        resources: [
          { name: "figjam", uri: "ui://figjam", description: "FigJam App" },
          { name: "spec", uri: "figma://spec", description: "Spec" },
        ],
      },
      "server",
      definition,
    );

    expect(reconstructed.map((tool) => tool.name)).toEqual(["figma_get_nodes", "figma_read_spec"]);
  });

  it("filters included tools without hiding non-ui resources", () => {
    const definition = {
      command: "npx",
      args: ["-y", "figma"],
      includeTools: ["get_node*"],
      excludeTools: ["get_nodes_secret"],
    };

    const tools = [
      {
        name: "get_screenshot",
        description: "Screenshot",
        inputSchema: { type: "object" as const },
      },
      { name: "get_nodes", description: "Nodes", inputSchema: { type: "object" as const } },
      {
        name: "get_nodes_secret",
        description: "Secret nodes",
        inputSchema: { type: "object" as const },
      },
    ];
    const resources = [
      { name: "figjam", uri: "figma://figjam", description: "FigJam" },
      { name: "widget", uri: "ui://widget", description: "Widget" },
    ];

    const { metadata } = buildToolMetadata({
      tools,
      resources,
      definition,
      serverName: "figma",
      prefix: "server",
    });

    expect(metadata.map((tool) => tool.name)).toEqual(["figma_get_nodes", "figma_read_figjam"]);

    const reconstructed = reconstructToolMetadata(
      "figma",
      {
        configHash: computeServerHash(definition),
        cachedAt: Date.now(),
        tools,
        resources,
      },
      "server",
      definition,
    );

    expect(reconstructed.map((tool) => tool.name)).toEqual([
      "figma_get_nodes",
      "figma_read_figjam",
    ]);
  });

  it("honors per-server toolPrefix while building live metadata", () => {
    const { metadata } = buildToolMetadata({
      tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
      resources: [],
      definition: { command: "npx", args: ["-y", "github"], toolPrefix: "none" },
      serverName: "github",
      prefix: "server",
    });

    expect(metadata.map((tool) => tool.name)).toEqual(["search"]);
  });

  it("sanitizes registered names while preserving raw MCP names", () => {
    const { metadata } = buildToolMetadata({
      tools: [
        {
          name: "namespace.tool",
          description: "Namespaced tool",
          inputSchema: { type: "object" },
        },
      ],
      resources: [],
      definition: { command: "npx", args: ["-y", "demo"] },
      serverName: "demo",
      prefix: "server",
    });

    expect(metadata).toEqual([
      expect.objectContaining({
        name: "demo_namespace_tool",
        originalName: "namespace.tool",
      }),
    ]);
  });

  it("retains distinct raw identities when live metadata aliases collide", () => {
    const { metadata } = buildToolMetadata({
      tools: [
        { name: "namespace.tool", description: "Dotted", inputSchema: { type: "object" } },
        { name: "namespace_tool", description: "Underscored", inputSchema: { type: "object" } },
        {
          name: "read_namespace.tool",
          description: "Tool before colliding resource",
          inputSchema: { type: "object" },
        },
      ],
      resources: [
        { name: "namespace.tool", uri: "docs://namespace.tool", description: "Resource" },
      ],
      definition: { command: "npx", args: ["-y", "demo"] },
      serverName: "demo",
      prefix: "server",
    });

    expect(new Set(metadata.map((tool) => tool.name)).size).toBe(4);
    expect(metadata.map((tool) => [tool.originalName, tool.description])).toEqual([
      ["namespace.tool", "Dotted"],
      ["namespace_tool", "Underscored"],
      ["read_namespace.tool", "Tool before colliding resource"],
      ["read_namespace_tool", "Resource"],
    ]);
    expect(metadata[0]?.name).toMatch(/^demo_namespace_tool_[0-9a-f]{8}$/);
    expect(metadata[1]?.name).toMatch(/^demo_namespace_tool_[0-9a-f]{8}$/);
    expect(metadata[2]?.name).toBe("demo_read_namespace_tool");
    expect(metadata[3]?.name).toMatch(/^demo_read_namespace_tool_[0-9a-f]{8}$/);
  });

  it("retains distinct raw identities when cached metadata aliases collide", () => {
    const definition: ServerEntry = { command: "npx", args: ["-y", "demo"] };
    const reconstructed = reconstructToolMetadata(
      "demo",
      {
        configHash: "hash",
        cachedAt: Date.now(),
        tools: [
          { name: "namespace.tool", description: "Dotted", inputSchema: { type: "object" } },
          { name: "namespace_tool", description: "Underscored", inputSchema: { type: "object" } },
          {
            name: "read_namespace.tool",
            description: "Tool before colliding resource",
            inputSchema: { type: "object" },
          },
        ],
        resources: [
          { name: "namespace.tool", uri: "docs://namespace.tool", description: "Resource" },
        ],
      },
      "server",
      definition,
    );

    expect(new Set(reconstructed.map((tool) => tool.name)).size).toBe(4);
    expect(reconstructed.map((tool) => [tool.originalName, tool.description])).toEqual([
      ["namespace.tool", "Dotted"],
      ["namespace_tool", "Underscored"],
      ["read_namespace.tool", "Tool before colliding resource"],
      ["read_namespace_tool", "Resource"],
    ]);
    expect(reconstructed[0]?.name).toMatch(/^demo_namespace_tool_[0-9a-f]{8}$/);
    expect(reconstructed[1]?.name).toMatch(/^demo_namespace_tool_[0-9a-f]{8}$/);
    expect(reconstructed[2]?.name).toBe("demo_read_namespace_tool");
    expect(reconstructed[3]?.name).toMatch(/^demo_read_namespace_tool_[0-9a-f]{8}$/);
  });

  it("filters excluded tools during direct tool registration from cache", async () => {
    const config = {
      settings: { toolPrefix: "server" },
      mcpServers: {
        figma: {
          command: "npx",
          args: ["-y", "figma"],
          directTools: true,
          excludeTools: ["figma_get_screenshot", "read_figjam"],
        },
      },
    } satisfies McpConfig;

    const cache: MetadataCache = {
      version: 2,
      servers: {
        figma: {
          configHash: computeServerHash(config.mcpServers.figma),
          cachedAt: Date.now(),
          tools: [
            {
              name: "get_screenshot",
              description: "Screenshot",
              inputSchema: { type: "object" },
            },
            { name: "get_nodes", description: "Nodes", inputSchema: { type: "object" } },
          ],
          resources: [{ name: "figjam", uri: "ui://figjam", description: "FigJam" }],
        },
      },
    };

    const specs = await resolvePinnedTools(config, cache, "server");

    expect(specs.map((spec) => spec.prefixedName)).toEqual(["figma_get_nodes"]);
  });

  it("honors per-server toolPrefix during direct tool registration from cache", async () => {
    const config = {
      settings: { toolPrefix: "none" },
      mcpServers: {
        github: {
          command: "npx",
          args: ["-y", "github"],
          directTools: true,
          toolPrefix: "server",
        },
      },
    } satisfies McpConfig;

    const cache: MetadataCache = {
      version: 2,
      servers: {
        github: {
          configHash: computeServerHash(config.mcpServers.github),
          cachedAt: Date.now(),
          tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
          resources: [],
        },
      },
    };

    const specs = await resolvePinnedTools(config, cache, "none");

    expect(specs.map((spec) => spec.prefixedName)).toEqual(["github_search"]);
  });

  it("filters included tools during direct tool registration from cache", async () => {
    const config = {
      settings: { toolPrefix: "server" },
      mcpServers: {
        figma: {
          command: "npx",
          args: ["-y", "figma"],
          directTools: true,
          includeTools: ["get_node*", "figma_read_figjam"],
          excludeTools: ["get_nodes_secret"],
        },
      },
    } satisfies McpConfig;

    const cache: MetadataCache = {
      version: 2,
      servers: {
        figma: {
          configHash: computeServerHash(config.mcpServers.figma),
          cachedAt: Date.now(),
          tools: [
            {
              name: "get_screenshot",
              description: "Screenshot",
              inputSchema: { type: "object" },
            },
            { name: "get_nodes", description: "Nodes", inputSchema: { type: "object" } },
            {
              name: "get_nodes_secret",
              description: "Secret nodes",
              inputSchema: { type: "object" },
            },
          ],
          resources: [{ name: "figjam", uri: "ui://figjam", description: "FigJam" }],
        },
      },
    };

    const specs = await resolvePinnedTools(config, cache, "server");

    expect(specs.map((spec) => spec.prefixedName)).toEqual(["figma_get_nodes"]);
  });

  it("matches mcp-prefixed exclusions when toolPrefix is mcp", async () => {
    const config = {
      settings: { toolPrefix: "mcp" },
      mcpServers: {
        "my-server": {
          command: "npx",
          args: ["-y", "my-server"],
          directTools: true,
          excludeTools: ["mcp__my_server__do_thing"],
        },
      },
    } satisfies McpConfig;

    const cache: MetadataCache = {
      version: 2,
      servers: {
        "my-server": {
          configHash: computeServerHash(config.mcpServers["my-server"]),
          cachedAt: Date.now(),
          tools: [
            { name: "do_thing", description: "Does a thing", inputSchema: { type: "object" } },
            { name: "other_tool", description: "Another tool", inputSchema: { type: "object" } },
          ],
          resources: [],
        },
      },
    };

    const specs = await resolvePinnedTools(config, cache, "mcp");

    expect(specs.map((spec) => spec.prefixedName)).toEqual(["mcp__my_server__other_tool"]);
  });

  it("matches raw tool exclusions when toolPrefix is none", async () => {
    const config = {
      settings: { toolPrefix: "none" },
      mcpServers: {
        figma: {
          command: "npx",
          args: ["-y", "figma"],
          directTools: true,
          excludeTools: ["get_screenshot"],
        },
      },
    } satisfies McpConfig;

    const cache: MetadataCache = {
      version: 2,
      servers: {
        figma: {
          configHash: computeServerHash(config.mcpServers.figma),
          cachedAt: Date.now(),
          tools: [
            {
              name: "get_screenshot",
              description: "Screenshot",
              inputSchema: { type: "object" },
            },
            { name: "get_nodes", description: "Nodes", inputSchema: { type: "object" } },
          ],
          resources: [],
        },
      },
    };

    const specs = await resolvePinnedTools(config, cache, "none");

    expect(specs.map((spec) => spec.prefixedName)).toEqual(["get_nodes"]);
  });

  it("defaults toolPrefix to mcp, enforces 64-char sanitized names, and avoids double prompt prefixing", () => {
    expect(DEFAULT_TOOL_PREFIX).toBe("mcp");
    expect(resolveToolPrefix()).toBe("mcp");
    expect(resolveToolPrefix({ toolPrefix: "server" })).toBe("server");
    expect(formatToolName("weird:tool/name@v1", "my-server", "mcp")).toBe(
      "mcp__my_server__weird_tool_name_v1",
    );
    expect(formatPromptCommandName("daily-brief", "my-server", "mcp")).toBe(
      "mcp__my_server__daily-brief",
    );

    const longA = formatToolName(`extremely_long_tool_${"a".repeat(60)}_one`, "my-server", "mcp");
    const longB = formatToolName(`extremely_long_tool_${"a".repeat(60)}_two`, "my-server", "mcp");
    expect(longA.length).toBeLessThanOrEqual(MAX_PROVIDER_TOOL_NAME_LENGTH);
    expect(longB.length).toBeLessThanOrEqual(MAX_PROVIDER_TOOL_NAME_LENGTH);
    expect(longA).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(longB).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(longA).not.toBe(longB);
    expect(formatToolName(`extremely_long_tool_${"a".repeat(60)}_one`, "my-server", "mcp")).toBe(
      longA,
    );

    const candidates = getToolNameCandidates("get_issue", "gh-mcp", "mcp");
    expect(candidates).toContain("get_issue");
    expect(candidates).toContain("mcp__gh_mcp__get_issue");
    expect(candidates).not.toContain("mcp__gh_mcp_get_issue");
    expect(candidates).not.toContain("gh_mcp_get_issue");
    expect(candidates).not.toContain("gh_get_issue");
  });

  it("normalizes direct-tool inputSchema objects to guarantee type object and properties", () => {
    expect(normalizeDirectToolInputSchema(null)).toEqual({
      type: "object",
      properties: {},
    });
    expect(normalizeDirectToolInputSchema({ type: "object" })).toEqual({
      type: "object",
      properties: {},
    });
    expect(normalizeDirectToolInputSchema({ properties: { q: { type: "string" } } })).toEqual({
      type: "object",
      properties: { q: { type: "string" } },
    });
  });

  it("invalidates computeServerHash when oauth settings change while staying key-order invariant", () => {
    const base: ServerEntry = {
      url: "https://mcp.example.com",
      auth: "oauth",
      oauth: {
        clientId: "client-a",
        scope: "read",
      },
    };
    const reordered: ServerEntry = {
      url: "https://mcp.example.com",
      auth: "oauth",
      oauth: {
        scope: "read",
        clientId: "client-a",
      },
    };
    const changedScope: ServerEntry = {
      url: "https://mcp.example.com",
      auth: "oauth",
      oauth: {
        clientId: "client-a",
        scope: "read write",
      },
    };
    const disabledOAuth: ServerEntry = {
      url: "https://mcp.example.com",
      auth: "oauth",
      oauth: false,
    };

    expect(computeServerHash(base)).toBe(computeServerHash(reordered));
    expect(computeServerHash(base)).not.toBe(computeServerHash(changedScope));
    expect(computeServerHash(base)).not.toBe(computeServerHash(disabledOAuth));

    process.env.MCP_HASH_TOKEN = "secret-one";
    const envSecret: ServerEntry = {
      url: "https://mcp.example.com",
      auth: "oauth",
      oauth: { clientId: "client-a", clientSecret: "${MCP_HASH_TOKEN}" },
    };
    const firstHash = computeServerHash(envSecret);
    process.env.MCP_HASH_TOKEN = "secret-two";
    expect(computeServerHash(envSecret)).not.toBe(firstHash);
  });
});
