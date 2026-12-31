import { expect, it } from "vitest";
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseJsonConfig } from "../config-imports.ts";
import {
  example,
  fixture,
  initial,
  installedEntry,
  readConfig,
  server,
  serverName,
  writeConfig,
} from "./interactive-visualizer-install-fixture.ts";

it("keeps own __proto__ keys, unknown settings and other server definitions byte for byte", () => {
  const f = fixture();
  const { path } = f;
  const start = [
    "{",
    '  "__proto__": {',
    '    "mcpServers": {',
    '      "fromProto": {',
    '        "command": "proto"',
    "      }",
    "    }",
    "  },",
    '  "settings": {',
    '    "__proto__": {',
    '      "toolPrefix": "short"',
    "    },",
    '    "nested": {',
    '      "__proto__": [',
    "        null,",
    "        true",
    "      ]",
    "    }",
    "  },",
    '  "mcpServers": {',
    '    "__proto__": {',
    '      "command": "proto-server"',
    "    },",
    '    "other": {',
    '      "command": "retained",',
    '      "__proto__": {',
    '        "env": {',
    '          "A": "1"',
    "        }",
    "      }",
    "    }",
  ];
  const end = ["  },", '  "after": "✓"', "}", ""];
  const original = [...start, ...end].join("\n");
  const installed = [
    ...start.slice(0, -1),
    "    },",
    `    "${serverName}": {`,
    `      "command": ${JSON.stringify(process.execPath)},`,
    '      "args": [',
    `        ${JSON.stringify(server)}`,
    "      ],",
    '      "lifecycle": "lazy"',
    "    }",
    ...end,
  ].join("\n");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, original);

  expect(f.run("install")).toMatchObject({
    status: 0,
    stderr: "",
    stdout: `Installed ${serverName} at ${path}\n`,
  });
  expect(readFileSync(path, "utf8")).toBe(installed);
  expect(f.run("install")).toMatchObject({ status: 0, stderr: "" });
  expect(readFileSync(path, "utf8")).toBe(installed);
  expect(f.run("uninstall")).toMatchObject({
    status: 0,
    stderr: "",
    stdout: `Removed ${serverName} from ${path}\n`,
  });
  expect(readFileSync(path, "utf8")).toBe(original);
  expect(f.run("uninstall")).toMatchObject({
    status: 0,
    stderr: "",
    stdout: `${serverName} is not installed in ${path}\n`,
  });
  expect(readFileSync(path, "utf8")).toBe(original);
});

it.each([
  { command: process.execPath, args: ["/another/server.js"] },
  { command: process.execPath, args: ["--flag", server] },
  null,
  0,
])("leaves a foreign entry untouched: %j", (entry) => {
  const f = fixture();
  const { path } = f;
  writeConfig(path, { ...initial, mcpServers: { ...initial.mcpServers, [serverName]: entry } });
  const before = readFileSync(path);
  expect(f.run("install")).toMatchObject({
    status: 1,
    stderr: `Refusing to overwrite existing ${serverName} entry in ${path} because it does not match this local example install.\n`,
  });
  expect(readFileSync(path)).toEqual(before);
  expect(f.run("uninstall")).toMatchObject({
    status: 0,
    stderr: "",
    stdout: `Left ${serverName} unchanged because the existing entry does not match this local example install.\n`,
  });
  expect(readFileSync(path)).toEqual(before);
});

it("leaves a foreign relative script path untouched when run from the example directory", () => {
  const f = fixture("$ROOT/agent");
  const path = join(f.root, "agent", "fitch-mcp-adapter", "mcp.json");
  const foreign = {
    command: "node",
    args: ["dist/server.js"],
    cwd: join(f.root, "other-project"),
  };
  writeConfig(path, { ...initial, mcpServers: { ...initial.mcpServers, [serverName]: foreign } });
  const before = readFileSync(path);
  expect(f.run("install", { runCwd: example })).toMatchObject({
    status: 1,
    stderr: `Refusing to overwrite existing ${serverName} entry in ${path} because it does not match this local example install.\n`,
  });
  expect(readFileSync(path)).toEqual(before);
  expect(f.run("uninstall", { runCwd: example })).toMatchObject({
    status: 0,
    stderr: "",
    stdout: `Left ${serverName} unchanged because the existing entry does not match this local example install.\n`,
  });
  expect(readFileSync(path)).toEqual(before);
});

it("recognizes its installed server by resolved script path regardless of node binary", () => {
  const f = fixture();
  const { path } = f;
  const linkedServer = join(f.root, "linked-server.js");
  symlinkSync(server, linkedServer);
  const entry = { command: "another-node", args: [linkedServer], lifecycle: "lazy" };
  const config = { ...initial, mcpServers: { ...initial.mcpServers, [serverName]: entry } };

  writeConfig(path, config);
  expect(f.run("uninstall")).toMatchObject({
    status: 0,
    stderr: "",
    stdout: `Removed ${serverName} from ${path}\n`,
  });
  expect(readConfig(path)).toEqual(initial);

  writeConfig(path, config);
  expect(f.run("install")).toMatchObject({
    status: 0,
    stderr: "",
    stdout: `Installed ${serverName} at ${path}\n`,
  });
  expect(readConfig(path)).toEqual({
    ...initial,
    mcpServers: { ...initial.mcpServers, [serverName]: installedEntry },
  });
});

it("atomically updates JSONC without losing comments, other servers, or permissions", () => {
  const f = fixture();
  const { path } = f;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `{
    // Keep these settings
    "mcpServers": {
      "other": { "command": "retained", },
    },
  }\n`,
  );
  chmodSync(path, 0o640);
  const original = statSync(path);
  expect(f.run("install")).toMatchObject({ status: 0, stderr: "" });
  expect(statSync(path).ino).not.toBe(original.ino);
  expect(statSync(path).mode).toBe(original.mode);
  expect(parseJsonConfig(readFileSync(path, "utf8"))).toEqual({
    mcpServers: { other: { command: "retained" }, [serverName]: installedEntry },
  });
  expect(f.run("uninstall")).toMatchObject({ status: 0, stderr: "" });
  const restored = readFileSync(path, "utf8");
  expect(restored).toContain("// Keep these settings");
  expect(parseJsonConfig(restored)).toEqual({ mcpServers: { other: { command: "retained" } } });
});

it("retains comments around a sole server with a trailing comma", () => {
  const f = fixture();
  const { path } = f;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `{"mcpServers":{
    // Server list
    "${serverName}": ${JSON.stringify(installedEntry)}, // End
  }}\n`,
  );
  expect(f.run("uninstall")).toMatchObject({ status: 0, stderr: "" });
  const text = readFileSync(path, "utf8");
  expect(parseJsonConfig(text)).toEqual({ mcpServers: {} });
  expect(text).toContain("// Server list");
  expect(text).toContain("// End");
});

it.each(["first", "last"] as const)(
  "removes the %s server while retaining comments and other entries",
  (position) => {
    const f = fixture("$ROOT/agent");
    const path = join(f.root, "agent", "fitch-mcp-adapter", "mcp.json");
    const entry = `"${serverName}": ${JSON.stringify(installedEntry)}`;
    const other = `"other": { "command": "retained" }`;
    const first = position === "first" ? entry : other;
    const second = position === "first" ? other : entry;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `{
// Keep root
"mcpServers": {
  // Keep before
  ${first},
  // Keep middle
  ${second}
}
}
`,
    );
    expect(f.run("uninstall")).toMatchObject({
      status: 0,
      stderr: "",
      stdout: `Removed ${serverName} from ${path}\n`,
    });
    const text = readFileSync(path, "utf8");
    expect(parseJsonConfig(text)).toEqual({ mcpServers: { other: { command: "retained" } } });
    expect(text).toContain("// Keep root");
    expect(text).toContain("// Keep before");
    expect(text).toContain("// Keep middle");
    expect(text).toContain(other);
  },
);

it("accepts a UTF-8 BOM in the config document", () => {
  const f = fixture();
  const { path } = f;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `\uFEFF${JSON.stringify(initial, null, 2)}\n`);
  expect(f.run("install")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(path)).toEqual({
    ...initial,
    mcpServers: { ...initial.mcpServers, [serverName]: installedEntry },
  });

  writeFileSync(
    path,
    `\uFEFF${JSON.stringify({
      ...initial,
      mcpServers: { ...initial.mcpServers, [serverName]: installedEntry },
    })}\n`,
  );
  expect(f.run("uninstall")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(path)).toEqual(initial);
});

it("recognizes the resolved script path even with extra arguments and fields", () => {
  const f = fixture();
  const { path } = f;
  const config = {
    ...initial,
    mcpServers: {
      ...initial.mcpServers,
      [serverName]: { ...installedEntry, args: [server, "extra-arg"], extra: true },
    },
  };
  writeConfig(path, config);
  expect(f.run("install")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(path)).toEqual({
    ...initial,
    mcpServers: { ...initial.mcpServers, [serverName]: installedEntry },
  });
  writeConfig(path, config);
  expect(f.run("uninstall")).toMatchObject({ status: 0, stderr: "" });
  expect(readConfig(path)).toEqual(initial);
});

it.each([
  { document: "{invalid-json", error: "SyntaxError" },
  { document: "null", error: "ZodError" },
  { document: "[]", error: "ZodError" },
  { document: '{"mcpServers":[]}', error: "ZodError" },
])("rejects a malformed document without writing: $document", ({ document, error }) => {
  const f = fixture();
  const { path } = f;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, document);
  const install = f.run("install");
  expect(install.status).toBe(1);
  expect(install.stderr).toContain(error);
  expect(install.stderr).not.toContain("    at ");
  expect(readFileSync(path, "utf8")).toBe(document);
  const uninstall = f.run("uninstall");
  expect(uninstall.status).toBe(1);
  expect(uninstall.stderr).toContain(error);
  expect(uninstall.stderr).not.toContain("    at ");
  expect(readFileSync(path, "utf8")).toBe(document);
});
