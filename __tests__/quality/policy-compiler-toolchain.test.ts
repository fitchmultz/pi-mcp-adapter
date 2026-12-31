import { appendFileSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SOURCE_ROOT,
  SUBPROCESS_TEST_TIMEOUT_MS,
  checkPolicy,
  createPolicyRepositorySuite,
  deleteJsonSectionKey,
  patchJsonSection,
  writeRepoFile,
} from "./policy-fixture.ts";

const patchCompiler = (file: string, patch: Record<string, unknown>) => (root: string) =>
  patchJsonSection(root, file, "compilerOptions", patch);
const patchPkg = (section: string, patch: Record<string, unknown>) => (root: string) =>
  patchJsonSection(root, "package.json", section, patch);

describe("compiler, layout, and toolchain policy", () => {
  const withPolicyRepository = createPolicyRepositorySuite();
  it(
    "counts actual imported compiler members outside configured root globs",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async () => {
      const result = await withPolicyRepository((root) => {
        writeRepoFile(root, "uncovered/feature.ts", "export const value = 1;\n");
        writeRepoFile(root, "example.ts", 'export { value } from "./uncovered/feature.ts";\n');
        return checkPolicy(root);
      });
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it.each([
    [
      "compiler strictness",
      patchCompiler("tsconfig.json", { strict: false }),
      "compilerOptions.strict",
    ],
    [
      "root skipLibCheck enabled",
      patchCompiler("tsconfig.json", { skipLibCheck: true }),
      "tsconfig.json compilerOptions.skipLibCheck",
    ],
    [
      "build compiler strictness",
      patchCompiler("tsconfig.build.json", { noUncheckedIndexedAccess: false }),
      "tsconfig.build.json compilerOptions.noUncheckedIndexedAccess",
    ],
    [
      "build skipLibCheck enabled",
      patchCompiler("tsconfig.build.json", { skipLibCheck: true }),
      "tsconfig.build.json compilerOptions.skipLibCheck",
    ],
    [
      "checked JavaScript",
      patchCompiler("examples/interactive-visualizer/tsconfig.json", { checkJs: false }),
      "compilerOptions.checkJs",
    ],
    [
      "unchecked declarations",
      patchCompiler("tsconfig.declarations.json", { skipLibCheck: true }),
      "compilerOptions.skipLibCheck",
    ],
    [
      "uncovered source",
      (root: string) => writeRepoFile(root, "uncovered/feature.ts", "export const value = 1;\n"),
      "Maintained source is absent from compiler projects",
    ],
    [
      "uncovered declaration",
      (root: string) => writeRepoFile(root, "other.d.ts", "export {};\n"),
      "Declaration is absent from the declaration project",
    ],
    [
      "production import of test-only support",
      (root: string) => {
        writeRepoFile(root, "__tests__/support.ts", "export const value = 1;\n");
        writeRepoFile(root, "example.ts", 'export { value } from "./__tests__/support.ts";\n');
      },
      "Production build depends on test-only or diagnostic source:",
    ],
    [
      "shadowed instruction file",
      (root: string) => {
        writeRepoFile(root, "AGENTS.md", "# Agent instructions\n");
        writeRepoFile(root, "CLAUDE.md", "@AGENTS.md\n");
      },
      "Shadowed instruction file alongside AGENTS.md: CLAUDE.md",
    ],
    [
      "ignored source",
      (root: string) => {
        appendFileSync(join(root, ".gitignore"), "\nignored/\n");
        writeRepoFile(root, "ignored/feature.ts", "export const value = 1;\n");
      },
      "Unclassified ignored source",
    ],
    [
      "source hidden in .pi",
      (root: string) => writeRepoFile(root, ".pi/feature.ts", "export const value = 1;\n"),
      "Unclassified ignored source",
    ],
    [
      "source hidden in .dogfood",
      (root: string) => writeRepoFile(root, ".dogfood/feature.ts", "export const value = 1;\n"),
      "Unclassified ignored source",
    ],
    [
      "unauthorized size exemption in .gitattributes",
      (root: string) => appendFileSync(join(root, ".gitattributes"), "example.ts size-exempt\n"),
      "Unclassified .gitattributes entry: example.ts size-exempt",
    ],
    [
      "nested .gitattributes",
      (root: string) => writeRepoFile(root, "nested/.gitattributes", "*.ts linguist-generated\n"),
      "Nested .gitattributes is not permitted: nested/.gitattributes",
    ],
    [
      "reduced native lint scope",
      patchPkg("scripts", { lint: "oxlint --deny-warnings scripts" }),
      "Required acceptance script lint",
    ],
    [
      "short-circuiting tests",
      patchPkg("scripts", { test: "vitest run && npm run test:oauth" }),
      "Required acceptance script test",
    ],
    [
      "removed TypeScript compiler dependency",
      (root: string) => deleteJsonSectionKey(root, "package.json", "devDependencies", "typescript"),
      "Canonical TypeScript compiler devDependency is missing",
    ],
    [
      "removed tsrs lint backend",
      (root: string) => deleteJsonSectionKey(root, "package.json", "devDependencies", "tsrs"),
      "Type-aware lint backend devDependency tsrs is missing",
    ],
    [
      "legacy backend alongside tsrs",
      patchPkg("devDependencies", { "oxlint-tsgolint": "7.0.2007" }),
      "Use tsrs as the only type-aware lint backend",
    ],
    [
      "missing installed tsrs-lint backend artifact",
      (root: string) => {
        const nodeModules = join(root, "node_modules");
        const sourceModules = join(SOURCE_ROOT, "node_modules");
        rmSync(nodeModules, { recursive: true, force: true });
        mkdirSync(nodeModules, { recursive: true });
        for (const entry of readdirSync(sourceModules)) {
          if (entry !== ".bin") {
            symlinkSync(join(sourceModules, entry), join(nodeModules, entry), "junction");
          }
        }
        mkdirSync(join(nodeModules, ".bin"), { recursive: true });
      },
      "Missing installed tsrs lint backend artifact: node_modules/.bin/tsrs-lint",
    ],
  ])("rejects %s", { timeout: SUBPROCESS_TEST_TIMEOUT_MS }, async (_name, mutate, diagnostic) => {
    const result = await withPolicyRepository((root) => {
      mutate(root);
      return checkPolicy(root);
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(diagnostic);
  });

  it.each([
    ["1.99.0", false],
    ["^1.100.0+build.1", true],
    ["~1.100.0", true],
    ["1.100.0-rc.1", false],
    ["1.100.1-rc.1", true],
    ["01.100.0", false],
    ["1.100.0-01", false],
    ["1.100.x", false],
  ])(
    "checks toolchain minimum for SemVer %s",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async (oxlint, accepted) => {
      const result = await withPolicyRepository((root) => {
        patchJsonSection(root, "package.json", "devDependencies", { oxlint });
        return checkPolicy(root);
      });
      expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
      expect(result.stderr).toBe(
        accepted
          ? ""
          : `toolchain backend: Oxlint devDependency version ${oxlint} is below required minimum 1.100.0\n`,
      );
    },
  );
});
