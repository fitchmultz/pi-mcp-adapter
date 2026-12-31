import { execFile, execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { beforeAll } from "vitest";
import { z } from "zod";

const execFileAsync = promisify(execFile);
const recordSchema = z.record(z.string(), z.unknown());
const execFailureSchema = z.object({
  code: z.number().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
});

export const SOURCE_ROOT = process.cwd();
export const QUALITY_AGGREGATE_TIMEOUT_MS = 90_000;
export const SUBPROCESS_TEST_TIMEOUT_MS = 30_000;

export interface CommandResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function populateTemplateRepository(root: string): void {
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const file of [
    ".fitchhub/standards-record.json",
    ".gitattributes",
    ".gitignore",
    ".ignore",
    ".oxlintrc.json",
    ".oxfmtrc.json",
    "package.json",
    "tsconfig.json",
    "tsconfig.build.json",
    "tsconfig.declarations.json",
    "npm-normalize-package-bin.d.ts",
    "roam/css.d.ts",
    "roam/tsconfig.json",
    "__tests__/tsconfig.json",
    "examples/interactive-visualizer/tsconfig.json",
    "docs/quality-exceptions.md",
    "scripts/check-policy.mjs",
    "scripts/policy-workflow-checks.mjs",
    "scripts/check-directives.mjs",
    "scripts/check-size.sh",
    "scripts/check-waivers.mjs",
    "scripts/check-lockfile-registry.mjs",
    "scripts/quality-exceptions.mjs",
    "scripts/check.mjs",
    "scripts/run-checks.mjs",
    "scripts/typecheck-all.mjs",
    "scripts/tsc.mjs",
    "scripts/generate-metadata-cache-schema.mts",
    "metadata-cache-validator.ts",
    "scripts/build-host-browser.mjs",
    "host-browser.bundle.js",
    "ui-stream-constants.ts",
    "ui-stream-types.ts",
    "ui-session-timing.ts",
    "ui-link-url.ts",
    ...readdirSync(SOURCE_ROOT).filter((name) => /^host-browser-.*\.ts$/u.test(name)),
    ...readdirSync(join(SOURCE_ROOT, "conformance"))
      .filter((name) => name.endsWith(".sh"))
      .map((name) => `conformance/${name}`),
    ...readdirSync(join(SOURCE_ROOT, ".github/workflows"))
      .filter((name) => name.endsWith(".yml"))
      .map((name) => `.github/workflows/${name}`),
  ]) {
    const destination = join(root, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(SOURCE_ROOT, file), destination);
  }
  writeRepoFile(
    root,
    "__tests__/fixtures/android-keyring-binding.d.cts",
    "declare const binding: object;\nexport = binding;\n",
  );
  writeRepoFile(root, "example.ts", "export const value = 1;\n");
  writeRepoFile(root, "quality-exceptions.json", "[]\n");
  writeRepoFile(
    root,
    "examples/interactive-visualizer/src/example.ts",
    "export const value = 1;\n",
  );
  execFileSync(
    process.execPath,
    [resolve(SOURCE_ROOT, "node_modules/oxfmt/bin/oxfmt"), "--write", "."],
    { cwd: root },
  );
  execFileSync("git", ["add", "-A"], { cwd: root });
}

export type PolicyRepositoryRunner = <T>(run: (root: string) => Promise<T>) => Promise<T>;

export function createPolicyRepositorySuite(): PolicyRepositoryRunner {
  const templateRoot = join(tmpdir(), "adapter-policy-template");
  beforeAll(() => {
    mkdirSync(templateRoot);
    populateTemplateRepository(templateRoot);
    return () => rmSync(templateRoot, { recursive: true, force: true });
  });

  return async <T>(run: (root: string) => Promise<T>): Promise<T> => {
    const root = mkdtempSync(join(tmpdir(), "adapter-policy-"));
    try {
      cpSync(templateRoot, root, { recursive: true });
      symlinkSync(join(SOURCE_ROOT, "node_modules"), join(root, "node_modules"), "junction");
      return await run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

export function writeRepoFile(root: string, file: string, content: string): void {
  const destination = join(root, file);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, content);
}

export function replaceRepoFile(
  root: string,
  file: string,
  search: string | RegExp,
  replacement: string | ((match: string) => string),
): void {
  const path = join(root, file);
  const original = readFileSync(path, "utf8");
  const updated =
    typeof replacement === "string"
      ? original.replace(search, replacement)
      : original.replace(search, replacement);
  if (updated === original) {
    throw new Error(`Expected pattern not found in ${file}`);
  }
  writeFileSync(path, updated);
}

export function updateJson(
  root: string,
  file: string,
  update: (config: Record<string, unknown>) => Record<string, unknown>,
): void {
  const path = join(root, file);
  const config = recordSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  writeFileSync(path, `${JSON.stringify(update(config), null, 2)}\n`);
}

export function patchJsonSection(
  root: string,
  file: string,
  section: string,
  patch: Record<string, unknown>,
): void {
  updateJson(root, file, (config) => ({
    ...config,
    [section]: { ...recordSchema.parse(config[section]), ...patch },
  }));
}

export function deleteJsonSectionKey(
  root: string,
  file: string,
  section: string,
  key: string,
): void {
  updateJson(root, file, (config) => {
    const entries = { ...recordSchema.parse(config[section]) };
    delete entries[key];
    return { ...config, [section]: entries };
  });
}

export async function runCommand(
  command: string,
  args: readonly string[],
  cwd: string,
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = execFailureSchema.safeParse(error);
    return {
      status: failed.success && failed.data.code !== undefined ? failed.data.code : 1,
      stdout: failed.success ? (failed.data.stdout ?? "") : "",
      stderr: failed.success ? (failed.data.stderr ?? "") : "",
    };
  }
}

export function runNode(cwd: string, args: readonly string[]): Promise<CommandResult> {
  return runCommand(process.execPath, args, cwd);
}

export function checkPolicy(root: string): Promise<CommandResult> {
  return runNode(root, [resolve(root, "scripts/check-policy.mjs")]);
}

export function runOxlint(root: string, files: readonly string[]): Promise<CommandResult> {
  return runNode(root, [
    join(root, "node_modules/oxlint/bin/oxlint"),
    "--deny-warnings",
    "--format=agent",
    ...files,
  ]);
}

export function runQualityAggregate(root: string): Promise<CommandResult> {
  return runNode(root, [join(root, "scripts/check.mjs"), "quality"]);
}
