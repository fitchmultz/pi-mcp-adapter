import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createConfigWorkspace,
  useIsolatedConfigEnvironment,
  writeJson,
} from "./config-test-harness.ts";

describe("prototype-shaped keys in config files", () => {
  useIsolatedConfigEnvironment();

  it("merges and edits own server names without treating inherited properties as entries", async () => {
    const { project } = createConfigWorkspace();
    const shared = join(project, ".mcp.json");
    const adapter = join(project, ".pi", "fitch-mcp-adapter", "mcp.json");
    writeJson(shared, {
      mcpServers: {
        ["__proto__"]: { command: "proto-bin" },
        toString: { command: "string-bin" },
        constructor: { directTools: true },
      },
    });
    writeJson(adapter, { mcpServers: { ["__proto__"]: { directTools: true } } });
    const {
      loadMcpConfig,
      getServerProvenance,
      writeDirectToolsConfig,
      writeProjectServerDisabledOverride,
      writeSharedServerEntry,
    } = await import("../config.ts");
    const servers = loadMcpConfig(undefined, project).mcpServers;
    expect(Object.getPrototypeOf(servers)).toBe(Object.prototype);
    expect(Object.keys(servers).sort()).toEqual(["__proto__", "toString"]);
    expect(servers["__proto__"]).toEqual({ command: "proto-bin", directTools: true });
    expect(servers["toString"]).toEqual({ command: "string-bin" });

    writeSharedServerEntry(adapter, "constructor", { command: "constructor-bin" });
    writeDirectToolsConfig(
      new Map([
        ["toString", true],
        ["__proto__", true],
      ]),
      getServerProvenance(undefined, project),
    );
    for (const name of ["toString", "__proto__"]) {
      writeProjectServerDisabledOverride(undefined, project, name, true);
    }
    expect(JSON.parse(readFileSync(adapter, "utf8"))).toEqual({
      mcpServers: {
        ["__proto__"]: { directTools: true, disabled: true },
        toString: { directTools: true, disabled: true },
        constructor: { command: "constructor-bin" },
      },
    });
  });

  it("preserves prototype-shaped server names and record keys through real imports", async () => {
    const { home, project } = createConfigWorkspace();
    writeJson(join(project, ".mcp.json"), {
      imports: ["cursor", "codex", "opencode"],
      mcpServers: {},
    });
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: { constructor: { command: "cursor-bin" } },
    });
    writeJson(join(home, ".codex", "config.json"), {
      mcp_servers: {
        ["__proto__"]: {
          url: "https://codex.example.test/mcp",
          env_http_headers: { ["__proto__"]: "HEADER_ENV", toString: "TRACE_ENV" },
        },
      },
    });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        toString: { type: "local", command: ["node"], environment: { ["__proto__"]: "value" } },
      },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: {
        hasOwnProperty: {
          type: "remote",
          url: "https://opencode.example.test/mcp",
          headers: { ["__proto__"]: "header" },
        },
      },
    });
    const { loadMcpConfig } = await import("../config.ts");
    const { mcpServers } = loadMcpConfig(undefined, project);
    expect(Object.getPrototypeOf(mcpServers)).toBe(Object.prototype);
    expect(mcpServers).toEqual({
      constructor: { command: "cursor-bin" },
      ["__proto__"]: {
        url: "https://codex.example.test/mcp",
        headers: { ["__proto__"]: "$env:HEADER_ENV", toString: "$env:TRACE_ENV" },
      },
      toString: { command: "node", args: [], env: { ["__proto__"]: "value" } },
      hasOwnProperty: {
        url: "https://opencode.example.test/mcp",
        headers: { ["__proto__"]: "header" },
      },
    });
  });
});
