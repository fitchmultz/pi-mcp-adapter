import { execFile, execFileSync } from "node:child_process";
import {
  appendFileSync,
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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

const execFileAsync = promisify(execFile);
const source = process.cwd();
const recordSchema = z.record(z.string(), z.unknown());
const QUALITY_AGGREGATE_TIMEOUT_MS = 90_000;
const SUBPROCESS_TEST_TIMEOUT_MS = 30_000;
let templateRoot = "";
const roots: string[] = [];

function write(root: string, file: string, content: string): void {
  const destination = join(root, file);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, content);
}

function buildTemplateRepository(): string {
  const root = mkdtempSync(join(tmpdir(), "adapter-policy-template-"));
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
    ...readdirSync(source).filter((name) => /^host-browser-.*\.ts$/u.test(name)),
    ...readdirSync(join(source, "conformance"))
      .filter((name) => name.endsWith(".sh"))
      .map((name) => `conformance/${name}`),
    ...readdirSync(join(source, ".github/workflows"))
      .filter((name) => name.endsWith(".yml"))
      .map((name) => `.github/workflows/${name}`),
  ]) {
    const destination = join(root, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(source, file), destination);
  }
  write(
    root,
    "__tests__/fixtures/android-keyring-binding.d.cts",
    "declare const binding: object; export = binding;\n",
  );
  write(root, "example.ts", "export const value = 1;\n");
  write(root, "quality-exceptions.json", "[]\n");
  write(root, "examples/interactive-visualizer/src/example.ts", "export const value = 1;\n");
  execFileSync(process.execPath, [resolve("node_modules/oxfmt/bin/oxfmt"), "--write", "."], {
    cwd: root,
  });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "adapter-policy-"));
  roots.push(root);
  cpSync(templateRoot, root, { recursive: true });
  symlinkSync(join(source, "node_modules"), join(root, "node_modules"), "junction");
  return root;
}

function updateJson(
  root: string,
  file: string,
  update: (config: Record<string, unknown>) => Record<string, unknown>,
): void {
  const path = join(root, file);
  const config = recordSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  writeFileSync(path, `${JSON.stringify(update(config), null, 2)}\n`);
}

async function runNode(
  cwd: string,
  args: readonly string[],
): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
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

function check(root: string) {
  return runNode(root, [resolve(root, "scripts/check-policy.mjs")]);
}

function lint(root: string, files: readonly string[]) {
  return runNode(root, [
    join(root, "node_modules/oxlint/bin/oxlint"),
    "--deny-warnings",
    "--format=agent",
    ...files,
  ]);
}

function quality(root: string) {
  return runNode(root, [join(root, "scripts/check.mjs"), "quality"]);
}

beforeAll(() => {
  templateRoot = buildTemplateRepository();
});

afterAll(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  if (templateRoot !== "") {
    rmSync(templateRoot, { recursive: true, force: true });
    templateRoot = "";
  }
});

describe("quality policy", () => {
  it(
    "runs the actual quality aggregate on a valid reduced compiler and policy graph",
    { timeout: QUALITY_AGGREGATE_TIMEOUT_MS },
    async () => {
      const result = await quality(repository());
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    },
  );

  it(
    "propagates real lint, semantic, compiler, formatter, and policy failures through the quality aggregate",
    { timeout: QUALITY_AGGREGATE_TIMEOUT_MS },
    async () => {
      const root = repository();
      write(
        root,
        "example.ts",
        'debugger;\nexport const value: number="wrong";\nexport function parse(text: string): string { return JSON.parse(text); }\n',
      );
      write(root, ".prettierignore", "unrelated.ts\n");
      const result = await quality(root);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
      const combined = `${result.stdout}\n${result.stderr}`;
      expect(combined).toContain("no-debugger");
      expect(combined).toContain("no-unsafe-return");
      expect(combined).toContain("TS2322");
      expect(combined).toContain("example.ts");
      expect(combined).toContain("Unclassified nested quality configuration");
      expect(result.stdout).toContain("[check] lint: exit 1");
      expect(result.stdout).toContain("[check] typecheck:all: exit 1");
      expect(result.stdout).toContain("[check] build: exit 2");
      expect(result.stdout).toContain("[check] format:check: exit 1");
      expect(result.stdout).toContain("[check] check:policy: exit 1");
      expect(result.stdout).toContain("[check] check:directives: exit 0");
      expect(result.stdout).toContain("[check] check:size: exit 0");
      expect(result.stdout).toContain("[check] check:waivers: exit 0");
      expect(result.stdout).toContain("[check] lint:shell: exit 0");
      expect(result.stdout).toContain("[check] interactive-visualizer: exit 0");
      expect(result.stdout).toContain("[check] declarations: exit 0");
      expect(result.stdout).toContain("[check] check:cache-schema: exit 0");
      expect(result.stdout).toContain("[check] check:browser: exit 0");
    },
  );

  it(
    "accepts comments in the Oxlint configuration",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async () => {
      const root = repository();
      const file = ".oxlintrc.json";
      write(
        root,
        file,
        `// Repository lint configuration\n${readFileSync(join(root, file), "utf8")}`,
      );
      const result = await check(root);
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it.each([
    [
      "bulk suppressions",
      (root: string) => write(root, "oxlint-suppressions.json", "{}\n"),
      "Bulk lint suppressions are not permitted",
    ],
    [
      "disabled type-aware lint",
      (root: string) => {
        const file = ".oxlintrc.json";
        write(
          root,
          file,
          readFileSync(join(root, file), "utf8").replace('"typeAware": true', '"typeAware": false'),
        );
      },
      "Oxlint options.typeAware",
    ],
    [
      "source omitted from native lint",
      (root: string) => {
        const file = ".oxlintrc.json";
        write(
          root,
          file,
          readFileSync(join(root, file), "utf8").replace(
            '"ignorePatterns": [',
            '"ignorePatterns": ["example.ts",',
          ),
        );
      },
      "Maintained source is absent from native lint: example.ts",
    ],
    [
      "expanded sampling scope",
      (root: string) => {
        const file = ".oxlintrc.json";
        write(
          root,
          file,
          readFileSync(join(root, file), "utf8").replace(
            '"./sampling-handler.ts"',
            '"example.ts", "./sampling-handler.ts"',
          ),
        );
      },
      "QX-017 sampling files",
    ],
    [
      "expanded sampling declarations",
      (root: string) => {
        const file = ".oxlintrc.json";
        write(
          root,
          file,
          readFileSync(join(root, file), "utf8").replace(
            '"ModelPreferences",',
            '"ModelPreferences", "ModelHint",',
          ),
        );
      },
      "QX-017 sampling declarations",
    ],
    [
      "unrecorded sampling exception",
      (root: string) => write(root, "docs/quality-exceptions.md", "# Quality exceptions\n"),
      "Missing quality exception record: QX-017",
    ],
    [
      "shadowed instruction file",
      (root: string) => {
        write(root, "AGENTS.md", "# Agent instructions\n");
        write(root, "CLAUDE.md", "@AGENTS.md\n");
      },
      "Shadowed instruction file alongside AGENTS.md: CLAUDE.md",
    ],
    [
      "nested config",
      (root: string) => write(root, "scripts/.oxlintrc.json", "{}\n"),
      "Unclassified nested quality configuration",
    ],
    [
      "lint ignore file",
      (root: string) => write(root, ".oxlintignore", "**/*.ts\n"),
      "Unclassified nested quality configuration",
    ],
    [
      "implicit formatter ignore file",
      (root: string) => write(root, ".prettierignore", "example.ts\n"),
      "Unclassified nested quality configuration",
    ],
    [
      "Git-ignored implicit formatter ignore file",
      (root: string) => {
        appendFileSync(join(root, ".gitignore"), "\n.prettierignore\n");
        write(root, ".prettierignore", "example.ts\n");
      },
      "Unclassified ignored source or quality configuration",
    ],
    [
      "formatter exclusion",
      (root: string) =>
        updateJson(root, ".oxfmtrc.json", (config) => {
          const patterns = z.array(z.string()).parse(config["ignorePatterns"]);
          return { ...config, ignorePatterns: [...patterns, "**/*.ts"] };
        }),
      "Unclassified formatter ignore pattern",
    ],
    [
      "compiler strictness",
      (root: string) =>
        updateJson(root, "tsconfig.json", (config) => {
          const options = recordSchema.parse(config["compilerOptions"]);
          return { ...config, compilerOptions: { ...options, strict: false } };
        }),
      "compilerOptions.strict",
    ],
    [
      "build compiler strictness",
      (root: string) =>
        updateJson(root, "tsconfig.build.json", (config) => {
          const options = recordSchema.parse(config["compilerOptions"]);
          return { ...config, compilerOptions: { ...options, noUncheckedIndexedAccess: false } };
        }),
      "tsconfig.build.json compilerOptions.noUncheckedIndexedAccess",
    ],
    [
      "reduced native lint scope",
      (root: string) =>
        updateJson(root, "package.json", (config) => {
          const scripts = recordSchema.parse(config["scripts"]);
          return { ...config, scripts: { ...scripts, lint: "oxlint --deny-warnings scripts" } };
        }),
      "Required acceptance script lint",
    ],
    [
      "short-circuiting tests",
      (root: string) =>
        updateJson(root, "package.json", (config) => {
          const scripts = recordSchema.parse(config["scripts"]);
          return { ...config, scripts: { ...scripts, test: "vitest run && npm run test:oauth" } };
        }),
      "Required acceptance script test",
    ],
    [
      "missing full CI quality acceptance",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace("npm run check:quality", "npm run lint:agent"),
        );
      },
      "Required independent CI step is missing or changed",
    ],
    [
      "swallowed CI quality status",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(
            "npm run check:quality",
            "npm run check:quality || true",
          ),
        );
      },
      "Required independent CI step is missing or changed",
    ],
    [
      "shared automation inside required native source scope",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replaceAll("path: automation", "path: extension/automation"),
        );
      },
      "CI quality must check the extension checkout with shared automation as a sibling",
    ],
    [
      "production import of test-only support",
      (root: string) => {
        write(root, "__tests__/support.ts", "export const value = 1;\n");
        write(root, "example.ts", 'export { value } from "./__tests__/support.ts";\n');
      },
      "Production build depends on test-only or diagnostic source:",
    ],
    [
      "checked JavaScript",
      (root: string) =>
        updateJson(root, "examples/interactive-visualizer/tsconfig.json", (config) => {
          const options = recordSchema.parse(config["compilerOptions"]);
          return { ...config, compilerOptions: { ...options, checkJs: false } };
        }),
      "compilerOptions.checkJs",
    ],
    [
      "unchecked declarations",
      (root: string) =>
        updateJson(root, "tsconfig.declarations.json", (config) => {
          const options = recordSchema.parse(config["compilerOptions"]);
          return { ...config, compilerOptions: { ...options, skipLibCheck: true } };
        }),
      "compilerOptions.skipLibCheck",
    ],
    [
      "uncovered source",
      (root: string) => write(root, "uncovered/feature.ts", "export const value = 1;\n"),
      "Maintained source is absent from compiler projects",
    ],
    [
      "ignored source",
      (root: string) => {
        appendFileSync(join(root, ".gitignore"), "\nignored/\n");
        write(root, "ignored/feature.ts", "export const value = 1;\n");
      },
      "Unclassified ignored source",
    ],
    [
      "source hidden in .pi",
      (root: string) => write(root, ".pi/feature.ts", "export const value = 1;\n"),
      "Unclassified ignored source",
    ],
    [
      "source hidden in .dogfood",
      (root: string) => write(root, ".dogfood/feature.ts", "export const value = 1;\n"),
      "Unclassified ignored source",
    ],
    [
      "ignored quality config",
      (root: string) => {
        appendFileSync(join(root, ".gitignore"), "\n.oxlintignore\n");
        write(root, ".oxlintignore", "**/*.ts\n");
      },
      "Unclassified ignored source or quality configuration",
    ],
    [
      "uncovered declaration",
      (root: string) => write(root, "other.d.ts", "export {};\n"),
      "Declaration is absent from the declaration project",
    ],
    [
      "removed TypeScript compiler dependency",
      (root: string) =>
        updateJson(root, "package.json", (config) => {
          const devDependencies = recordSchema.parse(config["devDependencies"]);
          delete devDependencies["typescript"];
          return { ...config, devDependencies };
        }),
      "Canonical TypeScript compiler devDependency is missing",
    ],
    [
      "removed tsrs lint backend",
      (root: string) =>
        updateJson(root, "package.json", (config) => {
          const devDependencies = recordSchema.parse(config["devDependencies"]);
          delete devDependencies["tsrs"];
          return { ...config, devDependencies };
        }),
      "Type-aware lint backend devDependency tsrs is missing",
    ],
    [
      "legacy backend alongside tsrs",
      (root: string) =>
        updateJson(root, "package.json", (config) => {
          const devDependencies = recordSchema.parse(config["devDependencies"]);
          return {
            ...config,
            devDependencies: { ...devDependencies, "oxlint-tsgolint": "7.0.2007" },
          };
        }),
      "Use tsrs as the only type-aware lint backend",
    ],
    [
      "missing installed tsrs-lint backend artifact",
      (root: string) => {
        const nodeModules = join(root, "node_modules");
        const sourceModules = join(source, "node_modules");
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
    [
      "unverified npx lockfile-lint in CI",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        writeFileSync(
          file,
          `${readFileSync(file, "utf8")}\n          npx -y lockfile-lint@5.1.1 --path package-lock.json\n`,
        );
      },
      "CI workflow must not download unverified lockfile-lint via npx -y",
    ],
    [
      "missing standards record",
      (root: string) => {
        rmSync(join(root, ".fitchhub/standards-record.json"));
      },
      "Missing .fitchhub/standards-record.json",
    ],
    [
      "stale standards record version",
      (root: string) =>
        updateJson(root, ".fitchhub/standards-record.json", (config) => {
          const standards = z.array(recordSchema).parse(config["standards"]);
          for (const entry of standards) {
            if (entry["slug"] === "agent-baseline") {
              entry["version"] = "v1.8";
            }
          }
          return { ...config, standards };
        }),
      "Standards record must pin agent-baseline v1.9",
    ],
    [
      "enabled Oxlint typeCheck",
      (root: string) => {
        const file = ".oxlintrc.json";
        write(
          root,
          file,
          readFileSync(join(root, file), "utf8").replace('"typeCheck": false', '"typeCheck": true'),
        );
      },
      "Oxlint options.typeCheck",
    ],
    [
      "build skipLibCheck enabled",
      (root: string) =>
        updateJson(root, "tsconfig.build.json", (config) => {
          const options = recordSchema.parse(config["compilerOptions"]);
          return { ...config, compilerOptions: { ...options, skipLibCheck: true } };
        }),
      "tsconfig.build.json compilerOptions.skipLibCheck",
    ],
    [
      "toolchain below the Oxlint minimum",
      (root: string) =>
        updateJson(root, "package.json", (config) => {
          const devDependencies = recordSchema.parse(config["devDependencies"]);
          return { ...config, devDependencies: { ...devDependencies, oxlint: "1.99.0" } };
        }),
      "below required minimum 1.100.0",
    ],
    [
      "unpinned third-party action SHA",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(
            "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
            "actions/checkout@v7",
          ),
        );
      },
      "must pin external action or reusable workflow to a 40-character commit SHA: actions/checkout@v7",
    ],
    [
      "unpinned action in a flow-style step",
      (root: string) =>
        write(
          root,
          ".github/workflows/probe.yml",
          'name: Probe\non: push\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    steps: [{name: Checkout, "uses": "actions/checkout@v7"}]\n',
        ),
      "Workflow .github/workflows/probe.yml:6 must pin external action or reusable workflow to a 40-character commit SHA: actions/checkout@v7",
    ],
    [
      "floating read-only shared workflow",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(/(resolve-hosts\.yml@)[a-f0-9]{40}/u, "$1main"),
        );
      },
      "must pin external action or reusable workflow to a 40-character commit SHA: fitchmultz/.github/.github/workflows/resolve-hosts.yml@main",
    ],
    [
      "lost npm version queue",
      (root: string) => {
        const file = join(root, ".github/workflows/npm-version.yml");
        writeFileSync(file, readFileSync(file, "utf8").replace("queue: max", "queue: unknown"));
      },
      "npm version requires queue: max and cancel-in-progress: false",
    ],
    [
      "different shared automation SHA for npm version reconciliation",
      (root: string) => {
        const file = join(root, ".github/workflows/npm-version.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(
            /npm-release-bump\.yml@[a-f0-9]{40}/u,
            (pin) => `${pin.slice(0, -1)}${pin.endsWith("0") ? "1" : "0"}`,
          ),
        );
      },
      "Shared automation workflow calls must use the same commit SHA",
    ],
    [
      "different shared automation SHA in a CI checkout",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(
            "repository: fitchmultz/.github\n          ref: ${{ needs.resolve.outputs.automation-ref }}",
            'Repository: "  FitchMultz/.GitHub  "\n          Ref: 52fc7aad0cc8e2d99e4361a89f2b261a6c77ffb6',
          ),
        );
      },
      "Shared automation workflow calls must use the same commit SHA",
    ],
    [
      "different shared automation SHA passed to local release qualification",
      (root: string) => {
        const file = join(root, ".github/workflows/npm-release.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(
            "uses: ./.github/workflows/release-qualification.yml\n    with:\n      automation-ref: ${{ needs.plan.outputs.automation-ref }}",
            "uses: ./.github/workflows/release-qualification.yml\n    with:\n      AUTOMATION-REF: 52fc7aad0cc8e2d99e4361a89f2b261a6c77ffb6",
          ),
        );
      },
      "Shared automation workflow calls must use the same commit SHA",
    ],
    [
      "different shared automation SHA in the expectation forwarded to the host resolver",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(
            'default: ""',
            "default: 52fc7aad0cc8e2d99e4361a89f2b261a6c77ffb6",
          ),
        );
      },
      "Shared automation workflow calls must use the same commit SHA",
    ],
    [
      "automation checkout from a job that does not resolve the shared revision",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(
            "ref: ${{ needs.resolve.outputs.automation-ref }}",
            "ref: ${{ needs.changes.outputs.automation-ref }}",
          ),
        );
      },
      "shared automation checkout requires a full commit SHA or a resolved automation ref",
    ],
    [
      "service image without a digest",
      (root: string) =>
        write(
          root,
          ".github/workflows/probe.yml",
          'name: Probe\non: push\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    services:\n      db:\n        "image" : postgres:18\n    steps:\n      - run: true\n',
        ),
      "must pin container image to a SHA-256 digest: postgres:18",
    ],
    [
      "container image without a digest in a flow mapping",
      (root: string) =>
        write(
          root,
          ".github/workflows/probe.yml",
          "name: Probe\non: push\njobs:\n  probe: {runs-on: ubuntu-latest, container: {image: 'node:26'}, steps: [{run: true}]}\n",
        ),
      "Workflow .github/workflows/probe.yml:4 must pin container image to a SHA-256 digest: node:26",
    ],
    [
      "service image without a digest in a flow mapping",
      (root: string) =>
        write(
          root,
          ".github/workflows/probe.yml",
          "name: Probe\non: push\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    services: {db: {image: 'postgres:18'}}\n    steps: [{run: true}]\n",
        ),
      "Workflow .github/workflows/probe.yml:6 must pin container image to a SHA-256 digest: postgres:18",
    ],
    [
      "plain numeric container image without a digest",
      (root: string) =>
        write(
          root,
          ".github/workflows/probe.yml",
          "name: Probe\non: push\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    container: 123\n    steps: [{run: true}]\n",
        ),
      "Workflow .github/workflows/probe.yml:6 must pin container image to a SHA-256 digest: 123",
    ],
    [
      "floating shared workflow with OIDC permissions",
      (root: string) => {
        write(
          root,
          ".github/workflows/probe.yml",
          "name: Probe\non: push\njobs:\n  probe:\n    permissions: {id-token: write}\n    uses: fitchmultz/.github/.github/workflows/resolve-hosts.yml@main\n",
        );
      },
      "Workflow .github/workflows/probe.yml:6 must pin external action or reusable workflow to a 40-character commit SHA: fitchmultz/.github/.github/workflows/resolve-hosts.yml@main",
    ],
    [
      "root skipLibCheck enabled",
      (root: string) =>
        updateJson(root, "tsconfig.json", (config) => {
          const options = recordSchema.parse(config["compilerOptions"]);
          return { ...config, compilerOptions: { ...options, skipLibCheck: true } };
        }),
      "tsconfig.json compilerOptions.skipLibCheck",
    ],
    [
      "unauthorized size exemption in .gitattributes",
      (root: string) => appendFileSync(join(root, ".gitattributes"), "example.ts size-exempt\n"),
      "Unclassified .gitattributes entry: example.ts size-exempt",
    ],
    [
      "nested .gitattributes",
      (root: string) => write(root, "nested/.gitattributes", "*.ts linguist-generated\n"),
      "Nested .gitattributes is not permitted: nested/.gitattributes",
    ],
    [
      "oversized inline shell heredoc in CI workflow",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        const body = Array.from({ length: 16 }, (_, index) => `          line-${index + 1}`).join(
          "\n",
        );
        writeFileSync(
          file,
          `${readFileSync(file, "utf8")}\n      - name: Oversized heredoc\n        run: |\n          cat <<'EOF'\n${body}\n          EOF\n`,
        );
      },
      "Inline shell heredoc in .github/workflows/ci.yml:",
    ],
    [
      "oversized second heredoc with an escaped delimiter",
      (root: string) => {
        const body = Array.from({ length: 16 }, (_, index) => `line-${index + 1}`).join("\n");
        write(
          root,
          "scripts/probe.sh",
          `cat <<FIRST <<\\EOF # <<IGNORED\none\nFIRST\n${body}\nEOF\n`,
        );
      },
      "Inline shell heredoc in scripts/probe.sh:1 has 16 lines (limit 15)",
    ],
    [
      "oversized quoted heredoc in a continued workflow command with an env-wrapped shell",
      (root: string) =>
        write(
          root,
          ".github/workflows/probe.yml",
          [
            "name: Probe",
            "on: push",
            "jobs:",
            "  probe:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - shell: /usr/bin/env bash {0}",
            "        run: |",
            '          output="$(cat \\',
            "            <<'END'-DOC",
            ...Array.from({ length: 16 }, (_, index) => `          line-${index + 1}`),
            "          END-DOC",
            '          )"',
            "",
          ].join("\n"),
        ),
      "Inline shell heredoc in .github/workflows/probe.yml:10 has 16 lines (limit 15)",
    ],
    [
      "oversized heredoc in a quoted run scalar",
      (root: string) => {
        const script = ["cat <<'EOF'", ...Array<string>(16).fill("text"), "EOF", ""].join("\n");
        write(
          root,
          ".github/workflows/probe.yml",
          `name: Probe\non: push\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    steps: [{run: ${JSON.stringify(script)}}]\n`,
        );
      },
      "Inline shell heredoc in .github/workflows/probe.yml:6 has 16 lines (limit 15)",
    ],
    [
      "missing lockfile registry check in CI",
      (root: string) => {
        const file = join(root, ".github/workflows/ci.yml");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(
            "run: node scripts/check-lockfile-registry.mjs",
            "run: true",
          ),
        );
      },
      "Required independent CI step is missing or changed: run: node scripts/check-lockfile-registry.mjs",
    ],
  ])("rejects %s", { timeout: SUBPROCESS_TEST_TIMEOUT_MS }, async (_name, mutate, diagnostic) => {
    const root = repository();
    mutate(root);
    const result = await check(root);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(diagnostic);
  });

  it.each([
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
      const root = repository();
      updateJson(root, "package.json", (config) => {
        const devDependencies = recordSchema.parse(config["devDependencies"]);
        return { ...config, devDependencies: { ...devDependencies, oxlint } };
      });
      const result = await check(root);
      expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
      expect(result.stderr).toBe(
        accepted
          ? ""
          : `toolchain backend: Oxlint devDependency version ${oxlint} is below required minimum 1.100.0\n`,
      );
    },
  );

  it(
    "accepts image digest pins and ignores heredoc data in workflows and non-heredoc shell syntax",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async () => {
      const root = repository();
      const digest = "a".repeat(64);
      write(
        root,
        ".github/workflows/probe.yml",
        [
          "name: Probe",
          "on: push",
          "jobs:",
          "  probe:",
          "    runs-on: ubuntu-latest",
          `    container: "node@sha256:${digest}"`,
          `    services: {db: {image: 'postgres@sha256:${digest}'}}`,
          "    steps:",
          `      - {'uses': "docker://alpine@sha256:${digest}"}`,
          "      - run: |",
          "          cat <<'EXAMPLE'",
          "          uses: actions/checkout@v7",
          ...Array<string>(14).fill("          # example"),
          "          EXAMPLE",
          "",
        ].join("\n"),
      );
      write(
        root,
        "scripts/probe.sh",
        [
          "shift=1",
          "value=$((2 << (shift + 1)))",
          'echo "$value" \'<<SINGLE\' "<<DOUBLE"',
          "cat <<<HERESTRING # <<COMMENT",
          "cat <<'END-DOC' # <<IGNORED",
          "text",
          "END-DOC",
          ...Array.from({ length: 16 }, () => "true"),
          "",
        ].join("\n"),
      );
      const result = await check(root);
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it(
    "allows the supported native sampling types in allowed files",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async () => {
      const root = repository();
      const files = ["sampling-handler.ts", "__tests__/runtime/sampling-handler.test.ts"];
      for (const file of files) {
        const names =
          file === "sampling-handler.ts"
            ? "CreateMessageRequest, CreateMessageResult, ModelPreferences, SamplingMessage, SamplingMessageContentBlock"
            : "CreateMessageRequest, ModelPreferences";
        write(
          root,
          file,
          `import type { ${names} } from "@modelcontextprotocol/client";\nexport type SamplingBridge = [${names}];\n`,
        );
      }
      const result = await lint(root, files);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    },
  );

  it(
    "rejects deprecated imports outside the narrow sampling allowance",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async () => {
      const root = repository();
      write(
        root,
        "other.ts",
        "/** @deprecated Native SDK types only. */\nexport type ModelPreferences = string;\n",
      );
      const cases: Array<[string, string, string]> = [
        ["sampling-handler.ts", "./other.ts", "ModelPreferences"],
        ["__tests__/runtime/sampling-handler.test.ts", "../../other.ts", "ModelPreferences"],
        ["nested/sampling-handler.ts", "@modelcontextprotocol/client", "ModelPreferences"],
        ["probe.ts", "@modelcontextprotocol/client", "ModelPreferences"],
      ];
      for (const [file, origin, name] of cases) {
        write(
          root,
          file,
          `import type { ${name} } from "${origin}";\nexport type Probe = ${name};\n`,
        );
      }
      const result = await lint(
        root,
        cases.map(([file]) => file),
      );
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
      for (const [file] of cases) {
        expect(result.stdout).toContain(`${file}:2:`);
      }
      expect(result.stdout).toContain("typescript(no-deprecated)");

      const hintRoot = repository();
      const hintFiles = ["sampling-handler.ts", "__tests__/runtime/sampling-handler.test.ts"];
      for (const file of hintFiles) {
        write(
          hintRoot,
          file,
          'import type { ModelHint } from "@modelcontextprotocol/client";\nexport type Probe = ModelHint;\n',
        );
      }
      const hintResult = await lint(hintRoot, hintFiles);
      expect(hintResult.status, `${hintResult.stdout}\n${hintResult.stderr}`).toBe(1);
      for (const file of hintFiles) {
        expect(hintResult.stdout).toContain(`${file}:2:`);
      }
      expect(hintResult.stdout).toContain("typescript(no-deprecated)");
    },
  );

  it(
    "counts actual imported compiler members outside configured root globs",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async () => {
      const root = repository();
      write(root, "uncovered/feature.ts", "export const value = 1;\n");
      write(root, "example.ts", 'export { value } from "./uncovered/feature.ts";\n');
      const result = await check(root);
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it("requires the schema's literal HTTPS prefix before URL normalization", async () => {
    const root = repository();
    updateJson(root, ".fitchhub/standards-record.json", (record) => ({
      ...record,
      $schema: "https:example.com",
    }));
    const result = await runNode(root, [resolve(root, "scripts/check-waivers.mjs"), "--probe"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("record.$schema: must be a valid https:// URL.");
  });

  it.each([
    [
      "expired waiver",
      {
        id: "expired-test-waiver",
        rule: "test-rule",
        scope: "tsconfig.json",
        approvedBy: "test",
        approvedAt: "2020-01-01",
        expiresOn: "2020-01-02",
        reason: "test",
        compensatingCheck: "test",
      },
      "Waiver expired-test-waiver expired on 2020-01-02",
    ],
    [
      "stale waiver whose removalCommand exits 0",
      {
        id: "stale-test-waiver",
        rule: "test-rule",
        scope: "tsconfig.json",
        approvedBy: "test",
        approvedAt: "2026-12-30",
        expiresOn: "2027-06-30",
        reason: "test",
        compensatingCheck: "test",
        removalCommand: "exit 0",
      },
      "Waiver stale-test-waiver is stale: removalCommand exited 0.",
    ],
    [
      "broken waiver probe exiting non-0/non-1",
      {
        id: "broken-test-waiver",
        rule: "test-rule",
        scope: "tsconfig.json",
        approvedBy: "test",
        approvedAt: "2026-12-30",
        expiresOn: "2027-06-30",
        reason: "test",
        compensatingCheck: "test",
        removalCommand: "exit 2",
      },
      "Waiver broken-test-waiver: broken removalCommand exited 2; expected exit 1 while active.",
    ],
  ])(
    "check-waivers --probe rejects %s",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async (_name, waiver, diagnostic) => {
      const root = repository();
      updateJson(root, ".fitchhub/standards-record.json", (config) => ({
        ...config,
        waivers: [waiver],
      }));
      const result = await runNode(root, [
        resolve(root, "scripts/check-waivers.mjs"),
        "--root",
        root,
        "--probe",
      ]);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(diagnostic);
    },
  );
});
