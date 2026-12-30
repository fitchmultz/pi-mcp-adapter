import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import stripJsonComments from "strip-json-comments";

type CliMain = (
  argv: string[],
  log: (line: string) => void,
  error: (line: string) => void,
) => Promise<number>;

async function loadMain(): Promise<CliMain> {
  return (await import("../../cli.js")).main;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

describe("cli init helper", () => {
  const originalHome = process.env.HOME;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const originalCwd = process.cwd();

  beforeEach(() => {
    // Cases that exercise an explicit agentDir set it after choosing their HOME.
    delete process.env.PI_CODING_AGENT_DIR;
    vi.resetModules();
  });

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    }
    process.chdir(originalCwd);
  });

  it("adds detected host imports to the Pi config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".claude", "mcp.json"), {
      mcpServers: {
        claudeServer: { command: "claude" },
      },
    });

    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    const exitCode = await main(
      ["init"],
      (line) => logs.push(line),
      (line) => errors.push(line),
    );

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);

    const piConfigPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
    expect(existsSync(piConfigPath)).toBe(true);
    const config = z
      .object({ imports: z.array(z.string()) })
      .parse(JSON.parse(readFileSync(piConfigPath, "utf-8")));
    expect(config.imports).toContain("claude-code");
    expect(logs.join("\n")).toContain("Updated");
  });

  it("detects TOML-only Codex config during dry-run", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-codex-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-codex-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const codexConfigPath = join(home, ".codex", "config.toml");
    mkdirSync(dirname(codexConfigPath), { recursive: true });
    writeFileSync(
      codexConfigPath,
      '[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n',
      "utf-8",
    );

    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    const exitCode = await main(
      ["init", "--dry-run"],
      (line) => logs.push(line),
      (line) => errors.push(line),
    );

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain(`codex: ${codexConfigPath}`);
    expect(logs.join("\n")).toContain("Detected host configs to import into Pi: codex");
    expect(existsSync(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"))).toBe(false);
  });

  it("re-reads the config at commit rather than overwriting changes made during discovery", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-fresh-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-fresh-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
    const configPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
    writeJson(configPath, { mcpServers: {} });
    const main = await loadMain();
    const status = await main(
      ["init"],
      (line) => {
        if (line.includes("Detected host configs to import")) {
          writeJson(configPath, {
            imports: ["codex"],
            settings: { extra: true },
            mcpServers: { added: { command: "keep" } },
          });
        }
      },
      () => {
        throw new Error("Unexpected CLI diagnostic");
      },
    );
    expect(status).toBe(0);
    const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    expect(raw).toEqual({
      imports: ["codex", "cursor"],
      settings: { extra: true },
      mcpServers: { added: { command: "keep" } },
    });
  });

  it.each([true, false])(
    "reports discovery enabled only if this commit enables it (concurrently on: %s)",
    async (concurrentlyOn) => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-discovery-race-"));
      try {
        process.env.HOME = home;
        process.chdir(home);
        writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
        const configPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
        writeJson(configPath, { settings: { hostConfigDiscovery: concurrentlyOn ? "off" : "on" } });
        const main = await loadMain();
        const logs: string[] = [];
        const status = await main(
          ["init", "--discover-host-configs"],
          (line) => {
            logs.push(line);
            if (line.includes("Detected host configs to import")) {
              writeJson(configPath, {
                settings: { hostConfigDiscovery: concurrentlyOn ? "on" : "off" },
              });
            }
          },
          (line) => {
            throw new Error(line);
          },
        );

        expect(status).toBe(0);
        const raw: unknown = JSON.parse(readFileSync(configPath, "utf-8"));
        expect(raw).toEqual({ imports: ["cursor"], settings: { hostConfigDiscovery: "on" } });
        expect(logs).toContain(`Updated ${configPath}`);
        expect(logs.some((line) => line.startsWith("Host config discovery is explicit"))).toBe(
          !concurrentlyOn,
        );
      } finally {
        process.chdir(originalCwd);
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it("loads existing Pi config as JSONC and lists .agents standard paths", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-jsonc-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-jsonc-project-"));
    process.env.HOME = home;
    process.chdir(project);

    mkdirSync(join(home, ".pi", "agent", "fitch-mcp-adapter"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"),
      `{
      // Existing config stays editable by humans.
      "imports": ["vscode",],
      "mcpServers": {
        "existing": { "command": "existing" },
      },
    }`,
      "utf-8",
    );

    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    const exitCode = await main(
      ["init", "--dry-run"],
      (line) => logs.push(line),
      (line) => errors.push(line),
    );

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    const output = logs.join("\n");
    expect(output).toContain(`User-global .agents MCP: ${join(home, ".agents", "mcp.json")}`);
    expect(output).toContain(
      `User-global .agents nested MCP: ${join(home, ".agents", "mcp", "mcp.json")}`,
    );
    expect(output).toContain("No Pi config changes needed.");
  });

  it("explicitly enables host fallback discovery without changing external files", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-discovery-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-discovery-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const hostPath = join(home, ".cursor", "mcp.json");
    writeJson(hostPath, { mcpServers: { cursorServer: { command: "cursor" } } });

    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    const exitCode = await main(
      ["init", "--discover-host-configs"],
      (line) => logs.push(line),
      (line) => errors.push(line),
    );

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    const piConfigPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
    const config = z
      .object({ settings: z.unknown() })
      .parse(JSON.parse(readFileSync(piConfigPath, "utf-8")));
    expect(config.settings).toEqual({
      hostConfigDiscovery: "on",
    });
    expect(readFileSync(hostPath, "utf-8")).toContain("cursorServer");
    expect(logs.join("\n")).toContain("Opting in to host-specific fallback discovery");
  });

  it.each([
    {
      preserved: "property order",
      document: `${JSON.stringify(
        {
          imports: ["vscode"],
          settings: { toolPrefix: "short", hostConfigDiscovery: "off" },
          custom: 1,
          mcpServers: { existing: { command: "existing" } },
        },
        null,
        2,
      )}\n`,
      expected: [
        "{",
        '  "imports": [',
        '    "vscode",',
        '    "cursor"',
        "  ],",
        '  "settings": {',
        '    "toolPrefix": "short",',
        '    "hostConfigDiscovery": "on"',
        "  },",
        '  "custom": 1,',
        '  "mcpServers": {',
        '    "existing": {',
        '      "command": "existing"',
        "    }",
        "  }",
        "}",
        "",
      ],
    },
    {
      preserved: "own __proto__ keys, nested settings and unrelated servers",
      document:
        '{"__proto__":{"mcpServers":{"fromProto":{"command":"proto"}}},"imports":["vscode"],' +
        '"settings":{"__proto__":{"hostConfigDiscovery":"on"},"nested":{"__proto__":{"keep":true}}},' +
        '"mcpServers":{"__proto__":{"command":"proto-server"},' +
        '"other":{"command":"retained","args":["space arg"],"__proto__":{"env":{"A":"1"}}},' +
        '"opaque":[null,3]}}',
      expected: [
        "{",
        '  "__proto__": {',
        '    "mcpServers": {',
        '      "fromProto": {',
        '        "command": "proto"',
        "      }",
        "    }",
        "  },",
        '  "imports": [',
        '    "vscode",',
        '    "cursor"',
        "  ],",
        '  "settings": {',
        '    "__proto__": {',
        '      "hostConfigDiscovery": "on"',
        "    },",
        '    "nested": {',
        '      "__proto__": {',
        '        "keep": true',
        "      }",
        "    },",
        '    "hostConfigDiscovery": "on"',
        "  },",
        '  "mcpServers": {',
        '    "__proto__": {',
        '      "command": "proto-server"',
        "    },",
        '    "other": {',
        '      "command": "retained",',
        '      "args": [',
        '        "space arg"',
        "      ],",
        '      "__proto__": {',
        '        "env": {',
        '          "A": "1"',
        "        }",
        "      }",
        "    },",
        '    "opaque": [',
        "      null,",
        "      3",
        "    ]",
        "  }",
        "}",
        "",
      ],
    },
  ])(
    "keeps the existing Pi config $preserved when it adds imports and discovery",
    async ({ document, expected }) => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-order-home-"));
      const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-order-project-"));
      process.env.HOME = home;
      process.chdir(project);
      writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
      const piConfigPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
      mkdirSync(dirname(piConfigPath), { recursive: true });
      writeFileSync(piConfigPath, document, "utf-8");

      const logs: string[] = [];
      const errors: string[] = [];
      const main = await loadMain();
      const exitCode = await main(
        ["init", "--discover-host-configs"],
        (line) => logs.push(line),
        (line) => errors.push(line),
      );

      expect(exitCode).toBe(0);
      expect(errors).toEqual([]);
      expect(logs).toContain(`Updated ${piConfigPath}`);
      expect(readFileSync(piConfigPath, "utf-8")).toBe(expected.join("\n"));
    },
  );

  it.each([
    {
      input: "an array document",
      document: "[]",
      argv: ["init", "--discover-host-configs"],
      message: "expected an object",
      cannotRead: false,
    },
    {
      input: "malformed JSON",
      document: '{"imports":',
      argv: ["init"],
      message: "",
      cannotRead: true,
    },
    {
      input: "a string settings container",
      document: '{"settings":"on"}',
      argv: ["init", "--discover-host-configs"],
      message: "settings must be an object",
      cannotRead: false,
    },
    {
      input: "an array settings container when only imports change",
      document: '{"settings":["on"]}',
      argv: ["init"],
      message: "settings must be an object",
      cannotRead: false,
    },
    {
      input: "null mcpServers even when the legacy alias is present",
      document: '{"mcpServers":null,"mcp-servers":{}}',
      argv: ["init"],
      message: "mcpServers must be an object",
      cannotRead: false,
    },
    {
      input: "a null mcp-servers alias",
      document: '{"mcp-servers":null}',
      argv: ["init"],
      message: "mcpServers must be an object",
      cannotRead: false,
    },
  ])(
    "rejects $input before writing the Pi config",
    async ({ document, argv, message, cannotRead }) => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-malformed-home-"));
      const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-malformed-project-"));
      process.env.HOME = home;
      process.chdir(project);
      writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
      const piConfigPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
      mkdirSync(dirname(piConfigPath), { recursive: true });
      writeFileSync(piConfigPath, document, "utf-8");

      const logs: string[] = [];
      const errors: string[] = [];
      const main = await loadMain();
      const expected = cannotRead
        ? `Cannot read MCP config at ${piConfigPath}:`
        : `Invalid MCP config at ${piConfigPath}: ${message}`;
      await expect(
        main(
          argv,
          (line) => logs.push(line),
          (line) => errors.push(line),
        ),
      ).rejects.toThrow(expected);

      expect(readFileSync(piConfigPath, "utf-8")).toBe(document);
      expect(logs).toEqual([]);
      expect(errors).toEqual([]);
    },
  );

  it("refuses to replace a non-array imports value when adding host imports", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-imports-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-imports-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
    const piConfigPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(piConfigPath), { recursive: true });
    const document = '{"imports":"vscode"}\n';
    writeFileSync(piConfigPath, document, "utf-8");

    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    await expect(
      main(
        ["init"],
        (line) => logs.push(line),
        (line) => errors.push(line),
      ),
    ).rejects.toThrow(
      `Cannot add host imports to MCP config at ${piConfigPath}: existing imports is not an array`,
    );
    expect(readFileSync(piConfigPath, "utf-8")).toBe(document);
  });

  it.each(["--dryrun", "junk"])(
    "rejects unknown init argument %s before writing config",
    async (argument) => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-typo-home-"));
      const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-typo-project-"));
      process.env.HOME = home;
      process.chdir(project);
      writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
      const piConfigPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");

      const logs: string[] = [];
      const errors: string[] = [];
      const main = await loadMain();
      const exitCode = await main(
        ["init", argument],
        (line) => logs.push(line),
        (line) => errors.push(line),
      );

      expect(exitCode).toBe(1);
      expect(errors).toEqual([`Unknown init option: ${argument}`]);
      expect(logs).toEqual([]);
      expect(existsSync(piConfigPath)).toBe(false);
    },
  );

  it("retains supported and unsupported existing imports entries when appending", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-imports-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-imports-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
    const piConfigPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(piConfigPath), { recursive: true });
    writeFileSync(piConfigPath, '{"imports":["vscode",1]}\n', "utf-8");

    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    const exitCode = await main(
      ["init"],
      (line) => logs.push(line),
      (line) => errors.push(line),
    );

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    const parsed: unknown = JSON.parse(readFileSync(piConfigPath, "utf-8"));
    expect(parsed).toEqual({ imports: ["vscode", 1, "cursor"] });
  });

  it("preserves JSONC comments and trailing commas when updating existing Pi config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-jsonc-edit-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-jsonc-edit-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
    const piConfigPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(piConfigPath), { recursive: true });
    const document = `{
  // Existing config stays editable by humans.
  "imports": [
    "vscode", // keep existing import
  ],
  "settings": {
    "toolPrefix": "short", // keep setting
    "hostConfigDiscovery": "off",
  },
  "custom": 1,
}
`;
    writeFileSync(piConfigPath, document, "utf-8");

    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    const exitCode = await main(
      ["init", "--discover-host-configs"],
      (line) => logs.push(line),
      (line) => errors.push(line),
    );

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    const updated = readFileSync(piConfigPath, "utf-8");
    expect(updated).toContain("// Existing config stays editable by humans.");
    expect(updated).toContain("// keep existing import");
    expect(updated).toContain("// keep setting");
    expect(updated).toContain('"custom": 1,');
    const parsed: unknown = JSON.parse(stripJsonComments(updated, { trailingCommas: true }));
    expect(parsed).toEqual({
      imports: ["vscode", "cursor"],
      settings: { toolPrefix: "short", hostConfigDiscovery: "on" },
      custom: 1,
    });
  });

  it("leaves an already current JSONC Pi config byte-for-byte untouched", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-noop-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-noop-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
    const piConfigPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(piConfigPath), { recursive: true });
    const document = `{
  // Keep exact spacing and comments.
  "imports_note": "unrelated", "imports": ["cursor",],
  "settings": {"hostConfigDiscovery": "on",},
}
`;
    writeFileSync(piConfigPath, document, "utf-8");

    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    const exitCode = await main(
      ["init", "--discover-host-configs"],
      (line) => logs.push(line),
      (line) => errors.push(line),
    );

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("No Pi config changes needed.");
    expect(readFileSync(piConfigPath, "utf-8")).toBe(document);
  });

  it("updates a symlinked Pi config target without replacing the symlink", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-symlink-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-symlink-project-"));
    const targetDir = mkdtempSync(join(tmpdir(), "pi-mcp-cli-symlink-target-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
    const piConfigPath = join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json");
    mkdirSync(dirname(piConfigPath), { recursive: true });
    const targetPath = join(targetDir, "mcp.json");
    writeJson(targetPath, { mcpServers: {} });
    symlinkSync(targetPath, piConfigPath);

    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    const exitCode = await main(
      ["init", "--discover-host-configs"],
      (line) => logs.push(line),
      (line) => errors.push(line),
    );

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    expect(lstatSync(piConfigPath).isSymbolicLink()).toBe(true);
    const targetConfig = z
      .object({
        imports: z.array(z.string()),
        settings: z.object({ hostConfigDiscovery: z.string() }),
      })
      .parse(JSON.parse(readFileSync(targetPath, "utf-8")));
    expect(targetConfig.imports).toContain("cursor");
    expect(targetConfig.settings.hostConfigDiscovery).toBe("on");
  });

  it("writes detected host imports to PI_CODING_AGENT_DIR when set", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-home-"));
    const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-cli-agent-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cli-project-"));
    process.env.HOME = home;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.chdir(project);

    writeJson(join(home, ".claude", "mcp.json"), {
      mcpServers: {
        claudeServer: { command: "claude" },
      },
    });

    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    const exitCode = await main(
      ["init"],
      (line) => logs.push(line),
      (line) => errors.push(line),
    );

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);

    const piConfigPath = join(agentDir, "fitch-mcp-adapter", "mcp.json");
    expect(existsSync(piConfigPath)).toBe(true);
    expect(existsSync(join(home, ".pi", "agent", "fitch-mcp-adapter", "mcp.json"))).toBe(false);
    const config = z
      .object({ imports: z.array(z.string()) })
      .parse(JSON.parse(readFileSync(piConfigPath, "utf-8")));
    expect(config.imports).toContain("claude-code");
    expect(logs.join("\n")).toContain(piConfigPath);
  });

  it.each([undefined, "~/custom-agent"])(
    "uses live paths after import with PI_CODING_AGENT_DIR=%s",
    async (configuredAgentDir) => {
      const root = mkdtempSync(join(tmpdir(), "pi-mcp-cli-live-paths-"));
      try {
        const oldHome = join(root, "old-home");
        const oldAgentDir = join(oldHome, "old-agent");
        process.env.HOME = oldHome;
        process.env.PI_CODING_AGENT_DIR = oldAgentDir;
        const main = await loadMain();

        const home = join(root, "new-home");
        process.env.HOME = home;
        if (configuredAgentDir === undefined) {
          delete process.env.PI_CODING_AGENT_DIR;
        } else {
          process.env.PI_CODING_AGENT_DIR = configuredAgentDir;
        }
        const agentDir = join(
          home,
          configuredAgentDir === undefined ? ".pi/agent" : "custom-agent",
        );
        const piConfigPath = join(agentDir, "fitch-mcp-adapter", "mcp.json");
        writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: {} });
        process.chdir(home);
        const logs: string[] = [];
        const status = await main(
          ["init"],
          (line) => logs.push(line),
          (line) => {
            throw new Error(line);
          },
        );

        expect(status).toBe(0);
        const raw: unknown = JSON.parse(readFileSync(piConfigPath, "utf-8"));
        expect(raw).toEqual({ mcpServers: {}, imports: ["cursor"] });
        expect(existsSync(oldAgentDir)).toBe(false);
        expect(logs.join("\n")).toContain(
          `User-global native Pi MCP: ${join(agentDir, "mcp.json")}`,
        );
        expect(logs.join("\n")).toContain(
          `User-global standard MCP: ${join(home, ".config", "mcp", "mcp.json")}`,
        );
        expect(logs.join("\n")).toContain(
          `User-global .agents MCP: ${join(home, ".agents", "mcp.json")}`,
        );
        expect(logs.join("\n")).toContain(
          `User-global .agents nested MCP: ${join(home, ".agents", "mcp", "mcp.json")}`,
        );
        expect(logs.join("\n")).toContain(`Pi global override: ${piConfigPath}`);
        expect(logs).toContain(`Updated ${piConfigPath}`);
      } finally {
        process.chdir(originalCwd);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("can be imported when argv[1] does not name an existing file", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-cli-missing-entrypoint-"));
    try {
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          'const { main } = await import(process.argv[2]); process.exitCode = await main(["help"]);',
          join(root, "absent-entrypoint"),
          pathToFileURL(resolve("cli.js")).href,
        ],
        { encoding: "utf-8" },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Fitch MCP Adapter helper");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs when invoked through a symlinked bin path", () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cli-home-"));
    const binDir = mkdtempSync(join(tmpdir(), "pi-mcp-cli-bin-"));
    const symlinkPath = join(binDir, "fitch-mcp-adapter");
    symlinkSync(resolve("cli.js"), symlinkPath);

    const result = spawnSync(process.execPath, [symlinkPath, "init", "--dry-run"], {
      cwd: mkdtempSync(join(tmpdir(), "pi-mcp-cli-project-")),
      env: {
        ...process.env,
        HOME: home,
        PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
      },
      encoding: "utf-8",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Config discovery:");
    expect(result.stdout).toContain("No Pi config changes needed.");
  });

  it("explains that install now goes through `pi install`", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const main = await loadMain();
    const exitCode = await main(
      ["install"],
      (line) => logs.push(line),
      (line) => errors.push(line),
    );

    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Use `pi install npm:@fitchmultz/pi-mcp-adapter` instead");
    expect(logs).toEqual([]);
  });
});

describe("native contract launcher", () => {
  it("prints native contract help through a symlinked script directory", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-native-bin-"));
    try {
      const scripts = join(root, "scripts");
      symlinkSync(resolve("scripts"), scripts, "junction");
      const result = spawnSync(
        process.execPath,
        [join(scripts, "compat-native-tools.mjs"), "--help"],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Usage: node scripts/compat-native-tools.mjs");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
