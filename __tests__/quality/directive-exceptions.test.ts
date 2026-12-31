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
import { describe, expect, it } from "vitest";
import { parseSync } from "oxc-parser";
import { checkDirectives } from "../../scripts/check-directives.mjs";
import { loadExceptionSites, resolveExceptionSite } from "../../scripts/quality-exceptions.mjs";
import { type CommandResult, SUBPROCESS_TEST_TIMEOUT_MS, runCommand } from "./policy-fixture.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const lintConfig = fileURLToPath(new URL("../../.oxlintrc.json", import.meta.url));
const linter = fileURLToPath(new URL("../../node_modules/.bin/oxlint", import.meta.url));
const modules = fileURLToPath(new URL("../../node_modules", import.meta.url));
const compilerConfig = fileURLToPath(new URL("../../tsconfig.json", import.meta.url));
const exceptionRecord = new URL("../../docs/quality-exceptions.md", import.meta.url);

const unauthorizedDirective = "lint directive is not authorized for this operation";

interface CheckedSource {
  readonly status: number;
  readonly stderr: string;
  readonly cwd: string;
}

function checkSourceInDir(
  cwd: string,
  file: string,
  source: string,
  sites: readonly unknown[],
): CheckedSource {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), source);
  writeFileSync(join(cwd, "quality-exceptions.json"), JSON.stringify(sites));
  mkdirSync(join(cwd, "docs"), { recursive: true });
  copyFileSync(exceptionRecord, join(cwd, "docs/quality-exceptions.md"));
  return { ...checkDirectives({ cwd, files: [file] }), cwd };
}

function checkSourceOnce(
  file: string,
  source: string,
  sites: readonly unknown[],
): { status: number; stderr: string } {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "adapter-directives-")));
  try {
    const { status, stderr } = checkSourceInDir(cwd, file, source, sites);
    return { status, stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function withDirectiveSandbox<T>(
  run: (
    check: (file: string, source: string, sites?: readonly unknown[]) => CheckedSource,
  ) => Promise<T>,
): Promise<T> {
  const dirs: string[] = [];
  try {
    return await run((file, source, sites = []) => {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "adapter-directives-")));
      dirs.push(cwd);
      return checkSourceInDir(cwd, file, source, sites);
    });
  } finally {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function nativeLint(cwd: string, file = "forward.ts"): Promise<CommandResult> {
  symlinkSync(modules, join(cwd, "node_modules"), "junction");
  symlinkSync(repoRoot, join(cwd, "adapter"), "junction");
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
  return runCommand(
    linter,
    ["--deny-warnings", "--format", "unix", "--config", lintConfig, file],
    cwd,
  );
}

const exceptionSites = loadExceptionSites();
const managerSites = exceptionSites.filter((entry) => entry.id === "QX-024");
const managerFiles = [...new Set(managerSites.map((entry) => entry.file))];

function readForwardedSource(file: string): string {
  return readFileSync(new URL(`../../${file}`, import.meta.url), "utf8").replaceAll(
    '"./',
    '"./adapter/',
  );
}

function forwardedManagerEntries(file: string) {
  return managerSites
    .filter((entry) => entry.file === file)
    .map((entry) => Object.assign({}, entry, { file: "forward.ts" }));
}

it("records only the approved inline sites", () => {
  expect(exceptionSites.map(({ id, file, scope }) => [id, file, scope.name])).toEqual([
    ["QX-007", "__tests__/fixtures/oauth-cross-app-stdio.ts", "reportClientCapabilities"],
    ["QX-007", "__tests__/runtime/fixtures/elicitation-server.mjs", "reportClientCapabilities"],
    ["QX-024", "connection-http.ts", "constructor"],
    ["QX-024", "connection-runtime.ts", "SSEClientTransport"],
    ["QX-024", "connection-oauth-ownership.ts", "ownOAuthProvider"],
    ["QX-032", "host-contract.ts", "defineContextProperties"],
    ["QX-7001", "__tests__/catalog-metadata.test.ts", "descriptor"],
  ]);
});

// A case starts up to six checker processes and two linter processes: a hosted macOS runner has taken 5.3 seconds.
describe("manager operation inventory", { timeout: SUBPROCESS_TEST_TIMEOUT_MS }, () => {
  it.each(managerFiles)("accepts the actual native operations in %s", async (file) => {
    const source = readForwardedSource(file);
    const entries = forwardedManagerEntries(file);
    expect(entries.length).toBeGreaterThan(0);
    await withDirectiveSandbox(async (check) => {
      const result = check("forward.ts", source, entries);
      expect(result.status, result.stderr).toBe(0);
      const native = await nativeLint(result.cwd);
      expect(native.status, native.stdout + native.stderr).toBe(0);
    });
  });

  it.each(managerSites)("rejects unauthorized uses of $file $operation", async (entry) => {
    const source = readForwardedSource(entry.file);
    const entries = forwardedManagerEntries(entry.file);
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
    const expectedReplacementDiagnostic =
      entry.scope.type === "ExportNamedDeclaration" && entry.scope.source !== undefined
        ? "Exception scope is missing or ambiguous"
        : `Authorized operation changed for ${entry.id} forward.ts ${entry.rule}`;

    await withDirectiveSandbox(async (check) => {
      const copied = check("copied.ts", source, entries);
      const missing = check("forward.ts", withoutDirective, entries);
      const duplicate = check(
        "forward.ts",
        source.slice(0, offset) + comment + "\n" + source.slice(offset),
        entries,
      );
      const misplaced = check(
        "forward.ts",
        source.slice(0, end) + "\n" + source.slice(end),
        entries,
      );
      const replacedOp = entry.operation.replace(
        /SSEClientTransport|saveAuthorizationServerUrl/u,
        "unauthorized",
      );
      const replacement = check(
        "forward.ts",
        source.slice(0, operation) + replacedOp + source.slice(operation + entry.operation.length),
        entries,
      );
      const cases: readonly (readonly [CheckedSource, string])[] = [
        [copied, unauthorizedDirective],
        [missing, `unused exception site ${entry.id} ${entry.rule}`],
        [duplicate, unauthorizedDirective],
        [misplaced, unauthorizedDirective],
        [replacement, expectedReplacementDiagnostic],
      ];
      for (const [result, expectedDiagnostic] of cases) {
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain(expectedDiagnostic);
      }
      const unused = check(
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
      const rule = `${entry.rule.replace("/", "(")})`;
      expect(nativeMissing.stdout + nativeMissing.stderr).toContain(`forward.ts:${line}:`);
      expect(nativeMissing.stdout + nativeMissing.stderr).toContain(`[Error/${rule}]`);
      expect(unused.status).toBe(1);
      expect(unused.stderr).toContain("lint directive is not authorized");
      expect(nativeUnused.status).toBe(1);
      expect(nativeUnused.stdout + nativeUnused.stderr).toContain("Unused");
    });
  });

  it("rejects a same-named SSE export from a different declaration origin", () => {
    const file = "connection-runtime.ts";
    const source = readForwardedSource(file).replace(
      'UnauthorizedError,\n} from "@modelcontextprotocol/client";',
      'UnauthorizedError,\n} from "node:events";',
    );
    const result = checkSourceOnce("forward.ts", source, forwardedManagerEntries(file));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Exception scope is missing or ambiguous");
  });

  it("rejects a changed enclosing condition even when operation and path are unchanged", () => {
    const file = "connection-http.ts";
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8").replace(
      "if (legacySse)",
      "if (!legacySse)",
    );
    const result = checkSourceOnce(
      file,
      source,
      managerSites.filter((entry) => entry.file === file),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Authorized operation changed");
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
const descriptorSite = {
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
};

describe("operation-bound exceptions", { timeout: SUBPROCESS_TEST_TIMEOUT_MS }, () => {
  it.each([
    {
      name: "JSON Schema conditional keyword",
      source: descriptorSource,
      authorized: descriptorSite,
      neighbor: `${descriptorSource}export const unrelated = { if: { required: ["limit"] }, then: { required: ["state"] } };\n`,
      diagnostic: ["forward.ts:13:", "[Error/unicorn(no-thenable)]"],
    },
    {
      name: "native context descriptor copy",
      source: contextSource,
      authorized: contextSite,
      neighbor: `${contextSource}export function unrelated(value: object): string {\nreturn value as string;\n}\n`,
      diagnostic: ["forward.ts:7:", "[Error/typescript(no-unsafe-type-assertion)]"],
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
      await withDirectiveSandbox(async (check) => {
        const accepted = check("forward.ts", source, [authorized]);
        const unguarded = check("forward.ts", neighbor, [authorized]);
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
      });
    },
  );

  it.each([
    ["another file", "copied.ts", contextSource, unauthorizedDirective],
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
      unauthorizedDirective,
    ],
    [
      "another decision",
      "forward.ts",
      contextSource.replace("QX-032:", "QX-099:"),
      unauthorizedDirective,
    ],
    [
      "a range disable",
      "forward.ts",
      contextSource.replace("oxlint-disable-next-line", "oxlint-disable"),
      unauthorizedDirective,
    ],
    [
      "a blank line before the operation",
      "forward.ts",
      contextSource.replace(contextOperation, `\n${contextOperation}`),
      unauthorizedDirective,
    ],
    [
      "a duplicate operation",
      "forward.ts",
      contextSource +
        contextSource
          .slice(contextSource.indexOf("export function"))
          .replace("function defineContextProperties", "function duplicate"),
      unauthorizedDirective,
    ],
  ])("rejects %s", (_name, file, source, expectedDiagnostic) => {
    const result = checkSourceOnce(file, source, [contextSite]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(expectedDiagnostic);
  });

  it.each([
    {
      name: "descriptor-copy",
      source: contextSource,
      directive: contextDirective,
      operation: contextOperation,
      safeOperation: "return ctx;",
      site: contextSite,
      unsuppressedExpected: ["forward.ts:3:", "[Error/typescript(no-unsafe-type-assertion)]"],
      unusedExpected: "Unused oxlint-disable directive",
    },
    {
      name: "descriptor",
      source: descriptorSource,
      directive: descriptorDirective,
      operation: descriptorOperation,
      safeOperation: 'else: { required: ["limit"] }',
      site: descriptorSite,
      unsuppressedExpected: [
        "forward.ts:7:1: Do not add `then` to an object. [Error/unicorn(no-thenable)]",
      ],
      unusedExpected:
        "forward.ts:7:1: Unused oxlint-disable directive (no problems were reported). [Error]",
    },
  ])(
    "requires the $name directive to suppress a real finding at its site",
    async ({
      source,
      directive,
      operation,
      safeOperation,
      site,
      unsuppressedExpected,
      unusedExpected,
    }) => {
      await withDirectiveSandbox(async (check) => {
        const unsuppressed = check("forward.ts", source.replace(`${directive}\n`, ""), [site]);
        const unused = check("forward.ts", source.replace(operation, safeOperation), [site]);
        const [nativeUnsuppressed, nativeUnused] = await Promise.all([
          nativeLint(unsuppressed.cwd),
          nativeLint(unused.cwd),
        ]);
        expect(unsuppressed.status).toBe(1);
        expect(unsuppressed.stderr).toContain(`unused exception site ${site.id}`);
        expect(nativeUnsuppressed.status).toBe(1);
        for (const message of unsuppressedExpected) {
          expect(nativeUnsuppressed.stdout + nativeUnsuppressed.stderr).toContain(message);
        }
        expect(unused.status).toBe(1);
        expect(unused.stderr).toContain("Authorized operation changed");
        expect(nativeUnused.status).toBe(1);
        expect(nativeUnused.stdout + nativeUnused.stderr).toContain(unusedExpected);
      });
    },
  );
});
