import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import stripJsonComments from "strip-json-comments";
import { writeJson } from "../config-test-harness.ts";
import { cliFixture } from "./cli-fixture.ts";

const allowDiscovery = ["init", "--discover-host-configs"];

function writeConfig(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function readConfig(path: string): unknown {
  return JSON.parse(stripJsonComments(readFileSync(path, "utf8"), { trailingCommas: true }));
}

describe("CLI config writes", () => {
  it.each([
    {
      mode: "default agent",
      customAgent: false,
      discovery: false,
      host: ".claude",
      kind: "claude-code",
    },
    { mode: "custom agent", customAgent: true, discovery: true, host: ".cursor", kind: "cursor" },
  ])(
    "writes detected imports to the $mode without changing the host config",
    ({ customAgent, discovery, host, kind }) => {
      const f = cliFixture(customAgent);
      const hostPath = join(f.home, host, "mcp.json");
      writeJson(hostPath, { mcpServers: { example: { command: "echo" } } });
      const original = readFileSync(hostPath);
      const result = f.run(discovery ? allowDiscovery : ["init"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`Updated ${f.configPath}`);
      expect(readConfig(f.configPath)).toEqual({
        mcpServers: {},
        imports: [kind],
        ...(discovery ? { settings: { hostConfigDiscovery: "on" } } : {}),
      });
      expect(readFileSync(hostPath)).toEqual(original);
      expect(existsSync(join(f.home, ".pi", "agent"))).toBe(!customAgent);
    },
  );

  it("preserves JSONC comments, ordering, and unsupported imports while updating config", () => {
    const f = cliFixture();
    f.writeCursorConfig();
    writeConfig(
      f.configPath,
      `{
  // Keep editable config.
  "imports": [
    "vscode", 1, // Keep existing imports.
  ],
  "settings": {
    "toolPrefix": "short", // Keep this setting.
    "hostConfigDiscovery": "off",
  },
  "custom": 1,
  "mcpServers": { "existing": { "command": "keep" } },
}\n`,
    );
    const result = f.run(allowDiscovery);
    expect(result.status, result.stderr).toBe(0);
    const updated = readFileSync(f.configPath, "utf8");
    expect(updated).toMatch(/"imports"[\s\S]*"settings"[\s\S]*"custom"[\s\S]*"mcpServers"/);
    expect(updated).toContain("// Keep editable config.");
    expect(updated).toContain("// Keep existing imports.");
    expect(updated).toContain("// Keep this setting.");
    expect(updated).toContain('"custom": 1,');
    expect(readConfig(f.configPath)).toEqual({
      imports: ["vscode", 1, "cursor"],
      settings: { toolPrefix: "short", hostConfigDiscovery: "on" },
      custom: 1,
      mcpServers: { existing: { command: "keep" } },
    });
  });

  it("keeps own __proto__ keys and unrelated values when adding imports and enabling discovery", () => {
    const f = cliFixture();
    f.writeCursorConfig();
    const document =
      '{"__proto__":{"mcpServers":{"fromProto":{"command":"proto"}}},"imports":["vscode"],' +
      '"settings":{"__proto__":{"hostConfigDiscovery":"on"},"nested":{"__proto__":{"keep":true}}},' +
      '"mcpServers":{"__proto__":{"command":"proto-server"},' +
      '"other":{"command":"retained","args":["space arg"],"__proto__":{"env":{"A":"1"}}},' +
      '"opaque":[null,3]}}';
    writeConfig(f.configPath, document);
    const result = f.run(allowDiscovery);
    expect(result.status, result.stderr).toBe(0);
    expect(readConfig(f.configPath)).toEqual({
      ["__proto__"]: { mcpServers: { fromProto: { command: "proto" } } },
      imports: ["vscode", "cursor"],
      settings: {
        ["__proto__"]: { hostConfigDiscovery: "on" },
        nested: { ["__proto__"]: { keep: true } },
        hostConfigDiscovery: "on",
      },
      mcpServers: {
        ["__proto__"]: { command: "proto-server" },
        other: { command: "retained", args: ["space arg"], ["__proto__"]: { env: { A: "1" } } },
        opaque: [null, 3],
      },
    });
  });

  it("leaves an already current JSONC config byte-for-byte untouched", () => {
    const f = cliFixture();
    f.writeCursorConfig();
    const document = `{
  // Keep exact spacing and comments.
  "imports_note": "unrelated", "imports": ["cursor",],
  "settings": {"hostConfigDiscovery": "on",},
}\n`;
    writeConfig(f.configPath, document);
    const result = f.run(allowDiscovery);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("No Pi config changes needed.");
    expect(readFileSync(f.configPath, "utf8")).toBe(document);
  });

  it("updates a symlinked config target without replacing the symlink", () => {
    const f = cliFixture();
    f.writeCursorConfig();
    const target = join(f.root, "target", "mcp.json");
    writeJson(target, { mcpServers: {} });
    mkdirSync(dirname(f.configPath), { recursive: true });
    symlinkSync(target, f.configPath);
    const result = f.run(allowDiscovery);
    expect(result.status, result.stderr).toBe(0);
    expect(lstatSync(f.configPath).isSymbolicLink()).toBe(true);
    expect(readConfig(target)).toEqual({
      mcpServers: {},
      imports: ["cursor"],
      settings: { hostConfigDiscovery: "on" },
    });
  });

  it.each([
    { document: "[]", args: allowDiscovery, message: "expected an object" },
    { document: '{"imports":', args: ["init"], message: "Cannot read MCP config" },
    { document: '{"settings":"on"}', args: allowDiscovery, message: "settings must be an object" },
    { document: '{"settings":["on"]}', args: ["init"], message: "settings must be an object" },
    {
      document: '{"mcpServers":null,"mcp-servers":{}}',
      args: ["init"],
      message: "mcpServers must be an object",
    },
    { document: '{"mcp-servers":null}', args: ["init"], message: "mcpServers must be an object" },
    {
      document: '{"imports":"vscode"}',
      args: ["init"],
      message: "existing imports is not an array",
    },
  ])("rejects $document without overwriting the config", ({ document, args, message }) => {
    const f = cliFixture();
    f.writeCursorConfig();
    writeConfig(f.configPath, document);
    const result = f.run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(readFileSync(f.configPath, "utf8")).toBe(document);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(["on", "off"])(
    "merges concurrent edits and reports whether it enabled discovery (concurrently %s)",
    async (concurrentDiscovery) => {
      const f = cliFixture();
      f.writeCursorConfig();
      writeJson(f.configPath, {
        settings: { hostConfigDiscovery: concurrentDiscovery === "on" ? "off" : "on" },
      });
      for (const key of [
        "HOME",
        "USERPROFILE",
        "PI_CODING_AGENT_DIR",
        "XDG_CONFIG_HOME",
        "CLAUDE_CONFIG_DIR",
        "CODEX_HOME",
      ]) {
        vi.stubEnv(key, f.env[key]);
      }
      vi.spyOn(process, "cwd").mockReturnValue(f.cwd);
      const { main } = await import("../../cli.js");
      const logs: string[] = [];
      const status = await main(allowDiscovery, (line) => {
        logs.push(line);
        if (line.includes("Detected host configs to import")) {
          writeJson(f.configPath, {
            imports: ["codex"],
            settings: { hostConfigDiscovery: concurrentDiscovery, extra: true },
            mcpServers: { added: { command: "keep" } },
          });
        }
      });
      expect(status).toBe(0);
      expect(readConfig(f.configPath)).toEqual({
        imports: ["codex", "cursor"],
        settings: { hostConfigDiscovery: "on", extra: true },
        mcpServers: { added: { command: "keep" } },
      });
      expect(logs.some((line) => line.startsWith("Host config discovery is explicit"))).toBe(
        concurrentDiscovery === "off",
      );
    },
  );
});
