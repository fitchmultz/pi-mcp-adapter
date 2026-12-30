import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { parseSync } from "oxc-parser";
import { z } from "zod";
import { checkDirectives } from "../../scripts/check-directives.mjs";
import { loadExceptionSites, resolveExceptionSite } from "../../scripts/quality-exceptions.mjs";

const execFileAsync = promisify(execFile);

const checker = fileURLToPath(new URL("../../scripts/check-directives.mjs", import.meta.url));
const lintConfig = fileURLToPath(new URL("../../.oxlintrc.json", import.meta.url));
const linter = fileURLToPath(new URL("../../node_modules/.bin/oxlint", import.meta.url));
const modules = fileURLToPath(new URL("../../node_modules", import.meta.url));
const compilerConfig = fileURLToPath(new URL("../../tsconfig.json", import.meta.url));
const negativeTest = "__tests__/fixtures/published-types-consumer.test-d.mts";
const dirs: string[] = [];

function checkSource(file: string, source: string, sites: unknown[] = []) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "adapter-directives-")));
  dirs.push(cwd);
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), source);
  writeFileSync(join(cwd, "quality-exceptions.json"), JSON.stringify(sites));
  mkdirSync(join(cwd, "docs"), { recursive: true });
  copyFileSync(
    new URL("../../docs/quality-exceptions.md", import.meta.url),
    join(cwd, "docs/quality-exceptions.md"),
  );
  return { ...checkDirectives({ cwd, files: [file] }), cwd };
}

async function nativeLint(
  cwd: string,
  file = "forward.ts",
): Promise<{ status: number; stdout: string; stderr: string }> {
  symlinkSync(modules, join(cwd, "node_modules"), "junction");
  symlinkSync(fileURLToPath(new URL("../..", import.meta.url)), join(cwd, "adapter"), "junction");
  // Match the adapter's ESM package so transplanted files use the same SDK declarations.
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}\n');
  writeFileSync(
    join(cwd, "tsconfig.json"),
    JSON.stringify({
      extends: compilerConfig,
      compilerOptions: { rootDir: cwd },
      files: [file],
      include: [],
    }),
  );
  try {
    const { stdout, stderr } = await execFileAsync(
      linter,
      ["--deny-warnings", "--format", "unix", "--config", lintConfig, file],
      { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
    );
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = z
      .object({
        code: z.number().optional(),
        stdout: z.string().optional(),
        stderr: z.string().optional(),
      })
      .safeParse(error);
    return {
      status: failed.success && failed.data.code !== undefined ? failed.data.code : 1,
      stdout: failed.success ? (failed.data.stdout ?? "") : "",
      stderr: failed.success ? (failed.data.stderr ?? "") : "",
    };
  }
}

afterAll(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("directive policy", () => {
  it("discovers files via git ls-files when invoked through the CLI entrypoint", () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "adapter-directives-cli-")));
    dirs.push(cwd);
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(join(cwd, "bad.ts"), "// @ts-ignore nope\nexport const x = 1;\n");
    writeFileSync(join(cwd, "quality-exceptions.json"), "[]\n");
    const result = spawnSync(process.execPath, [checker], { cwd, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("bad.ts:1: TypeScript error suppression");
  });

  it("permits literal examples and described directives in approved negative type fixtures", () => {
    const literals = checkSource(
      "literal.ts",
      [
        'const text = "// oxlint-disable-next-line example";',
        "const regex = /https?:\\/\\//;",
        'const template = `// @ts-ignore ${regex.test("https://example.com")}`;',
        "/* notes\n oxlint-disable no-debugger */",
        "/*\n * eslint-disable no-debugger\n */",
        "/** @ts-ignore\n * not a TypeScript directive */",
      ].join("\n"),
    );
    const negatives = [
      negativeTest,
      "__tests__/oauth-config.test-d.ts",
      "__tests__/catalog-metadata.test-d.ts",
    ].map((file) =>
      checkSource(
        file,
        '// @ts-expect-error A string is not assignable to a number.\nconst number: number = "x";\n',
      ),
    );
    expect(literals.status, literals.stderr).toBe(0);
    for (const negative of negatives) {
      expect(negative.status, negative.stderr).toBe(0);
    }
  });

  it.each([
    [
      "oxlint",
      "src.ts",
      "// oxlint-disable-next-line no-console -- QX-001: reason\nfoo();\n",
      "lint directive",
    ],
    ["eslint", "src.ts", "/* eslint-disable no-console */\nfoo();\n", "lint directive"],
    ["ignore", "src.ts", "// @ts-ignore reason\nfoo();\n", "TypeScript error suppression"],
    ["triple-slash", "src.ts", "/// @ts-ignore reason\nfoo();\n", "TypeScript error suppression"],
    ["ignore suffix", "src.ts", "// @ts-ignoreXYZ\nfoo();\n", "TypeScript error suppression"],
    ["JSDoc ignore", "src.ts", "/** @ts-ignore */\nfoo();\n", "TypeScript error suppression"],
    ["JSDoc glued", "src.ts", "/**@ts-ignore*/\nfoo();\n", "TypeScript error suppression"],
    ["nocheck", "src.ts", "// @ts-nocheck\nfoo();\n", "TypeScript error suppression"],
    ["JS pragma", "src.js", "// @TS-NOCHECK\nfoo();\n", "TypeScript error suppression"],
    [
      "negative in implementation",
      "src.ts",
      "// @ts-expect-error mismatch\nfoo();\n",
      "restricted to approved type tests",
    ],
    [
      "short description",
      negativeTest,
      "// @ts-expect-error short\nfoo();\n",
      "at least ten characters",
    ],
    [
      "glued description",
      negativeTest,
      "// @ts-expect-errorThisIsNotADescription\nfoo();\n",
      "at least ten characters",
    ],
    [
      "JSDoc negative in implementation",
      "src.ts",
      "/** @ts-expect-error no description */\nfoo();\n",
      "restricted to approved type tests",
    ],
    [
      "JSDoc short description",
      negativeTest,
      "/** @ts-expect-error short */\nfoo();\n",
      "at least ten characters",
    ],
  ])("rejects %s", (_name, file, source, diagnostic) => {
    const result = checkSource(file, source);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${file}:1:`);
    expect(result.stderr).toContain(diagnostic);
  });

  it("finds a real directive inside a template expression", () => {
    const result = checkSource(
      "template.ts",
      "const text = `${(() => {\n// @ts-ignore mismatch\nreturn 1;\n})()}`;\n",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("template.ts:2: TypeScript error suppression");
  });

  it("finds a TypeScript directive at the end of a block comment", () => {
    const result = checkSource("block.ts", "/* notes\n @ts-ignore */\nfoo();\n");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("block.ts:2: TypeScript error suppression");
  });

  it("finds a TypeScript directive at the end of a multiline JSDoc comment", () => {
    const result = checkSource("block.ts", "/**\n * @ts-ignore */\nfoo();\n");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("block.ts:2: TypeScript error suppression");
  });

  it("fails if a maintained source cannot be parsed", () => {
    const result = checkSource("broken.ts", "const = ;");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("broken.ts: parse error:");
  });
});

const exceptionSites = loadExceptionSites();
const managerSites = exceptionSites.filter((entry) => entry.id === "QX-024");
const managerFiles = [...new Set(managerSites.map((entry) => entry.file))];

it("records only the nine approved inline sites", () => {
  expect(exceptionSites.map(({ id, file, scope }) => [id, file, scope.name])).toEqual([
    ["QX-007", "__tests__/fixtures/oauth-cross-app-stdio.ts", "reportClientCapabilities"],
    ["QX-007", "__tests__/runtime/fixtures/elicitation-server.mjs", "reportClientCapabilities"],
    ["QX-016", "__tests__/runtime/callback-http-lifetime.test.ts", "originalTokens"],
    ["QX-024", "connection-http.ts", "constructor"],
    ["QX-024", "connection-runtime.ts", "setLoggingLevel"],
    ["QX-024", "connection-runtime.ts", "SSEClientTransport"],
    ["QX-024", "connection-oauth-ownership.ts", "ownOAuthProvider"],
    ["QX-032", "host-contract.ts", "defineContextProperties"],
    ["QX-7001", "__tests__/catalog-metadata.test.ts", "descriptor"],
  ]);
});

// A case starts up to six checker processes and two linter processes: a hosted macOS runner has taken 5.3 seconds.
describe("manager operation inventory", { timeout: 30_000 }, () => {
  it.each(managerFiles)("accepts the actual native operations in %s", async (file) => {
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8").replaceAll(
      '"./',
      '"./adapter/',
    );
    const entries = managerSites
      .filter((entry) => entry.file === file)
      .map((entry) => Object.assign({}, entry, { file: "forward.ts" }));
    expect(entries.length).toBeGreaterThan(0);
    const result = checkSource("forward.ts", source, entries);
    expect(result.status, result.stderr).toBe(0);
    const native = await nativeLint(result.cwd);
    expect(native.status, native.stdout + native.stderr).toBe(0);
  });

  it.each(managerSites)("rejects unauthorized uses of $file $operation", async (entry) => {
    const source = readFileSync(new URL(`../../${entry.file}`, import.meta.url), "utf8").replaceAll(
      '"./',
      '"./adapter/',
    );
    const entries = managerSites
      .filter((siteEntry) => siteEntry.file === entry.file)
      .map((siteEntry) => Object.assign({}, siteEntry, { file: "forward.ts" }));
    const operation = resolveExceptionSite(
      entry,
      parseSync("forward.ts", source).program,
      source,
    ).start;
    const offset = source.lastIndexOf("// oxlint-disable-next-line", operation);
    expect(offset).toBeGreaterThanOrEqual(0);
    const end = source.indexOf("\n", offset);
    const comment = source.slice(offset, end);
    const withoutDirective = source.slice(0, offset) + source.slice(end + 1);
    const copied = checkSource("copied.ts", source, entries);
    const missing = checkSource("forward.ts", withoutDirective, entries);
    const duplicate = checkSource(
      "forward.ts",
      source.slice(0, offset) + comment + "\n" + source.slice(offset),
      entries,
    );
    const misplaced = checkSource(
      "forward.ts",
      source.slice(0, end) + "\n" + source.slice(end),
      entries,
    );
    const replacement = checkSource(
      "forward.ts",
      source.slice(0, operation) +
        entry.operation.replace(
          /SSEClientTransport|setLoggingLevel|saveAuthorizationServerUrl/u,
          "unauthorized",
        ) +
        source.slice(operation + entry.operation.length),
      entries,
    );
    const expectedReplacementDiagnostic =
      entry.scope.type === "ExportNamedDeclaration" && entry.scope.source !== undefined
        ? "Exception scope is missing or ambiguous"
        : `Authorized operation changed for ${entry.id} forward.ts ${entry.rule}`;
    const cases: readonly (readonly [typeof copied, string])[] = [
      [copied, "lint directive is not authorized for this operation"],
      [missing, `unused exception site ${entry.id} ${entry.rule}`],
      [duplicate, "lint directive is not authorized for this operation"],
      [misplaced, "lint directive is not authorized for this operation"],
      [replacement, expectedReplacementDiagnostic],
    ];
    for (const [result, expectedDiagnostic] of cases) {
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(expectedDiagnostic);
    }
    const unused = checkSource(
      "forward.ts",
      `${withoutDirective}\n${comment}\nexport const qxUnused = 1;\n`,
      entries,
    );
    const [nativeMissing, nativeUnused] = await Promise.all([
      nativeLint(missing.cwd),
      nativeLint(unused.cwd),
    ]);
    expect(nativeMissing.status).toBe(1);
    const line = withoutDirective.slice(0, offset).split("\n").length;
    const rule = entry.rule.replace("/", "(") + ")";
    expect(nativeMissing.stdout + nativeMissing.stderr).toContain(`forward.ts:${line}:`);
    expect(nativeMissing.stdout + nativeMissing.stderr).toContain(`[Error/${rule}]`);
    expect(unused.status).toBe(1);
    expect(unused.stderr).toContain("lint directive is not authorized");
    expect(nativeUnused.status).toBe(1);
    expect(nativeUnused.stdout + nativeUnused.stderr).toContain("Unused");
  });

  it("rejects a same-named SSE export from a different declaration origin", () => {
    const file = "connection-runtime.ts";
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
      .replaceAll('"./', '"./adapter/')
      .replace(
        'UnauthorizedError,\n} from "@modelcontextprotocol/client";',
        'UnauthorizedError,\n} from "node:events";',
      );
    const entries = managerSites
      .filter((entry) => entry.file === file)
      .map((entry) => Object.assign({}, entry, { file: "forward.ts" }));
    const result = checkSource("forward.ts", source, entries);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Exception scope is missing or ambiguous");
  });
});

const contextDirective =
  "// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-032: preserve the context's native descriptors.";
const contextOperation =
  "return Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(ctx), ...overrides }) as T;";
const contextSource = [
  'import type { ExtensionContext } from "@earendil-works/pi-coding-agent";',
  "export function defineContextProperties<T extends ExtensionContext>(ctx: T, overrides: PropertyDescriptorMap): T {",
  contextDirective,
  contextOperation,
  "}",
  "",
].join("\n");
const contextSite = {
  id: "QX-032",
  file: "forward.ts",
  rule: "typescript/no-unsafe-type-assertion",
  scope: { type: "FunctionDeclaration", name: "defineContextProperties" },
  path: ["body", "body", 0],
  nodeType: "ReturnStatement",
  operation: contextOperation,
  guards: [],
};
const captureDirective =
  "// oxlint-disable-next-line typescript/unbound-method -- QX-016: retain the original for a receiver-preserving call.";
const captureOperation = "McpOAuthProvider.prototype.tokens";
const neighboringMethod = "McpOAuthProvider.prototype.saveTokens";
const captureSource = [
  'import { McpOAuthProvider } from "./adapter/mcp-oauth-provider.ts";',
  "export const originalTokens =",
  captureDirective,
  `${captureOperation};`,
  "",
].join("\n");
const captureSite = {
  id: "QX-016",
  file: "forward.ts",
  rule: "typescript/unbound-method",
  scope: { type: "VariableDeclarator", name: "originalTokens" },
  path: ["init"],
  nodeType: "MemberExpression",
  operation: captureOperation,
  guards: [],
};
const capabilitySource = [
  'import assert from "node:assert/strict";',
  'import { McpServer } from "@modelcontextprotocol/server";',
  'const server = new McpServer({ name: "fixture", version: "1" });',
  'server.registerTool("caps", {}, function reportClientCapabilities() {',
  "// oxlint-disable-next-line typescript/no-deprecated -- QX-007: observe legacy initialized capabilities.",
  "const capabilities = server.server.getClientCapabilities();",
  "assert(capabilities !== undefined);",
  'return { content: [{ type: "text", text: JSON.stringify(capabilities) }] };',
  "});",
  "",
].join("\n");
const capabilityFunctionSource = [
  'import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";',
  'const mcp = new McpServer({ name: "fixture", version: "1" });',
  "const server = mcp.server;",
  "function reportClientCapabilities(): CallToolResult {",
  "// oxlint-disable-next-line typescript/no-deprecated -- QX-007: observe legacy initialized capabilities.",
  "const capabilities = server.getClientCapabilities();",
  'return { content: [{ type: "text", text: JSON.stringify(capabilities) }] };',
  "}",
  'mcp.registerTool("caps", {}, reportClientCapabilities);',
  "",
].join("\n");

const descriptorDirective =
  "// oxlint-disable-next-line unicorn/no-thenable -- QX-7001: JSON Schema conditional keyword, not a Promise thenable.";
const descriptorOperation = 'then: { required: ["limit"] }';
const descriptorSource = [
  "export const descriptor = {",
  "inputSchema: {",
  'type: "object" as const,',
  "allOf: [",
  "{",
  'if: { required: ["state"] },',
  descriptorDirective,
  `${descriptorOperation},`,
  "},",
  "],",
  "},",
  "};",
  "",
].join("\n");
const descriptorCase = {
  name: "JSON Schema conditional keyword",
  source: descriptorSource,
  directive: descriptorDirective,
  operation: descriptorOperation,
  replacement: 'then: () => ({ required: ["limit"] })',
  authorized: {
    file: "forward.ts",
    guards: [],
    id: "QX-7001",
    rule: "unicorn/no-thenable",
    scope: { type: "VariableDeclarator", name: "descriptor" },
    path: [
      "init",
      "properties",
      0,
      "value",
      "properties",
      1,
      "value",
      "elements",
      0,
      "properties",
      1,
    ],
    nodeType: "Property",
    operation: descriptorOperation,
  },
  neighbor: `${descriptorSource}export const unrelated = { if: { required: ["limit"] }, then: { required: ["state"] } };\n`,
  diagnostic: ["forward.ts:13:", "[Error/unicorn(no-thenable)]"],
};

describe("operation-bound exceptions", () => {
  it.each([
    descriptorCase,
    {
      name: "native context descriptor copy",
      source: contextSource,
      authorized: contextSite,
      neighbor: `${contextSource}export function unrelated(value: object): string {\nreturn value as string;\n}\n`,
      diagnostic: ["forward.ts:7:", "[Error/typescript(no-unsafe-type-assertion)]"],
    },
    {
      name: "OAuth token reader",
      source: captureSource,
      authorized: captureSite,
      neighbor: `${captureSource}export const unrelated = ${neighboringMethod};\n`,
      diagnostic: ["forward.ts:5:", "[Error/typescript(unbound-method)]"],
    },
    {
      name: "legacy initialized capabilities",
      source: capabilitySource,
      authorized: {
        file: "forward.ts",
        guards: [],
        id: "QX-007",
        rule: "typescript/no-deprecated",
        scope: { type: "FunctionExpression", name: "reportClientCapabilities" },
        path: ["body", "body", 0],
        nodeType: "VariableDeclaration",
        operation: "const capabilities = server.server.getClientCapabilities();",
      },
      neighbor: capabilitySource.replace(
        "assert(capabilities !== undefined);",
        "server.server.getClientVersion();\nassert(capabilities !== undefined);",
      ),
      diagnostic: [
        "forward.ts:7:15: `getClientVersion` is deprecated.",
        "[Error/typescript(no-deprecated)]",
      ],
    },
    {
      name: "legacy elicitation initialized capabilities",
      source: capabilityFunctionSource,
      authorized: {
        file: "forward.ts",
        guards: [],
        id: "QX-007",
        rule: "typescript/no-deprecated",
        scope: { type: "FunctionDeclaration", name: "reportClientCapabilities" },
        path: ["body", "body", 0],
        nodeType: "VariableDeclaration",
        operation: "const capabilities = server.getClientCapabilities();",
      },
      neighbor: capabilityFunctionSource.replace(
        "return { content:",
        "server.getClientVersion();\nreturn { content:",
      ),
      diagnostic: [
        "forward.ts:7:8: `getClientVersion` is deprecated.",
        "[Error/typescript(no-deprecated)]",
      ],
    },
  ])(
    "qualifies $name attachment and neighboring native protection",
    async ({ source, authorized, neighbor, diagnostic }) => {
      const accepted = checkSource("forward.ts", source, [authorized]);
      const unguarded = checkSource("forward.ts", neighbor, [authorized]);
      const [nativeAccepted, nativeRejected] = await Promise.all([
        nativeLint(accepted.cwd),
        nativeLint(unguarded.cwd),
      ]);
      expect(accepted.status, accepted.stderr).toBe(0);
      expect(unguarded.status, unguarded.stderr).toBe(0);
      expect(nativeAccepted.status, nativeAccepted.stdout + nativeAccepted.stderr).toBe(0);
      expect(nativeRejected.status).toBe(1);
      for (const message of diagnostic) {
        expect(nativeRejected.stdout + nativeRejected.stderr).toContain(message);
      }
    },
  );

  it.each([
    [
      "another file",
      "copied.ts",
      contextSource,
      "lint directive is not authorized for this operation",
    ],
    [
      "another function",
      "forward.ts",
      contextSource.replace("function defineContextProperties", "function unrelated"),
      "Exception scope is missing or ambiguous",
    ],
    [
      "another operation with the same directive count",
      "forward.ts",
      contextSource.replace(contextOperation, "return {} as T;"),
      "Authorized operation changed for QX-032 forward.ts typescript/no-unsafe-type-assertion",
    ],
    [
      "another rule",
      "forward.ts",
      contextSource.replace("typescript/no-unsafe-type-assertion", "eslint/no-console"),
      "lint directive is not authorized for this operation",
    ],
    [
      "another decision",
      "forward.ts",
      contextSource.replace("QX-032:", "QX-099:"),
      "lint directive is not authorized for this operation",
    ],
    [
      "a range disable",
      "forward.ts",
      contextSource.replace("oxlint-disable-next-line", "oxlint-disable"),
      "lint directive is not authorized for this operation",
    ],
    [
      "a blank line before the operation",
      "forward.ts",
      contextSource.replace(contextOperation, `\n${contextOperation}`),
      "lint directive is not authorized for this operation",
    ],
    [
      "a duplicate operation",
      "forward.ts",
      contextSource +
        contextSource
          .slice(contextSource.indexOf("export function"))
          .replace("function defineContextProperties", "function duplicate"),
      "lint directive is not authorized for this operation",
    ],
  ])("rejects %s", (_name, file, source, expectedDiagnostic) => {
    const result = checkSource(file, source, [contextSite]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(expectedDiagnostic);
  });

  it("requires the descriptor-copy directive to suppress a real finding at its site", async () => {
    const unsuppressed = checkSource(
      "forward.ts",
      contextSource.replace(`${contextDirective}\n`, ""),
      [contextSite],
    );
    const unused = checkSource(
      "forward.ts",
      contextSource.replace(contextOperation, "return ctx;"),
      [contextSite],
    );
    const [nativeUnsuppressed, nativeUnused] = await Promise.all([
      nativeLint(unsuppressed.cwd),
      nativeLint(unused.cwd),
    ]);
    expect(unsuppressed.status).toBe(1);
    expect(unsuppressed.stderr).toContain("unused exception site QX-032");
    expect(nativeUnsuppressed.status).toBe(1);
    expect(nativeUnsuppressed.stdout + nativeUnsuppressed.stderr).toContain("forward.ts:3:");
    expect(nativeUnsuppressed.stdout + nativeUnsuppressed.stderr).toContain(
      "[Error/typescript(no-unsafe-type-assertion)]",
    );

    expect(unused.status).toBe(1);
    expect(unused.stderr).toContain("Authorized operation changed");
    expect(nativeUnused.status).toBe(1);
    expect(nativeUnused.stdout + nativeUnused.stderr).toContain("Unused oxlint-disable directive");
  });

  it("rejects copied, replaced, duplicate and stale JSON Schema directives", () => {
    const entry = descriptorCase;
    const copied = checkSource("copied.ts", entry.source, [entry.authorized]);
    const replaced = checkSource(
      "forward.ts",
      entry.source.replace(entry.operation, entry.replacement),
      [entry.authorized],
    );
    const duplicate = checkSource(
      "forward.ts",
      entry.source.replace(entry.operation, `${entry.directive}\n${entry.operation}`),
      [entry.authorized],
    );
    const stale = checkSource("forward.ts", entry.source.replace(`${entry.directive}\n`, ""), [
      entry.authorized,
    ]);
    expect(copied.status, copied.stderr).toBe(1);
    expect(copied.stderr).toContain("lint directive is not authorized");
    expect(replaced.status, replaced.stderr).toBe(1);
    expect(replaced.stderr).toContain(
      `Authorized operation changed for ${entry.authorized.id} forward.ts ${entry.authorized.rule}`,
    );
    expect(duplicate.status, duplicate.stderr).toBe(1);
    expect(duplicate.stderr).toContain("lint directive is not authorized");
    expect(stale.status, stale.stderr).toBe(1);
    expect(stale.stderr).toContain("unused exception site");
  });

  it("requires the descriptor directive to suppress a real no-thenable finding at its site", async () => {
    const unsuppressed = checkSource(
      "forward.ts",
      descriptorSource.replace(`${descriptorDirective}\n`, ""),
      [descriptorCase.authorized],
    );
    const unused = checkSource(
      "forward.ts",
      descriptorSource.replace(descriptorOperation, 'else: { required: ["limit"] }'),
      [descriptorCase.authorized],
    );
    const [nativeUnsuppressed, nativeUnused] = await Promise.all([
      nativeLint(unsuppressed.cwd),
      nativeLint(unused.cwd),
    ]);
    expect(unsuppressed.status).toBe(1);
    expect(unsuppressed.stderr).toContain("unused exception site QX-7001");
    expect(nativeUnsuppressed.status).toBe(1);
    expect(nativeUnsuppressed.stdout + nativeUnsuppressed.stderr).toContain(
      "forward.ts:7:1: Do not add `then` to an object. [Error/unicorn(no-thenable)]",
    );

    expect(unused.status).toBe(1);
    expect(unused.stderr).toContain("Authorized operation changed");
    expect(nativeUnused.status).toBe(1);
    expect(nativeUnused.stdout + nativeUnused.stderr).toContain(
      "forward.ts:7:1: Unused oxlint-disable directive (no problems were reported). [Error]",
    );
  });

  it("rejects a changed enclosing condition even when operation and path are unchanged", () => {
    const file = "connection-http.ts";
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8").replace(
      "if (legacySse)",
      "if (!legacySse)",
    );
    const entries = managerSites.filter((entry) => entry.file === file);
    const result = checkSource(file, source, entries);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Authorized operation changed");
  });

  it("rejects copied, replaced and duplicate token reader captures", () => {
    const copied = checkSource("copied.ts", captureSource, [captureSite]);
    const replaced = checkSource(
      "forward.ts",
      captureSource.replace(captureOperation, neighboringMethod),
      [captureSite],
    );
    const duplicate = checkSource(
      "forward.ts",
      `${captureSource}\nfunction duplicate() {\nconst originalTokens =\n${captureDirective}\n${captureOperation};\n}\n`,
      [captureSite],
    );
    expect(copied.status).toBe(1);
    expect(copied.stderr).toContain("lint directive is not authorized for this operation");
    expect(replaced.status).toBe(1);
    expect(replaced.stderr).toContain("Authorized operation changed");
    expect(duplicate.status).toBe(1);
    expect(duplicate.stderr).toContain("Exception scope is missing or ambiguous");
  });
});
