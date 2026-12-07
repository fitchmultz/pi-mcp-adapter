import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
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
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

const source = process.cwd();
const roots: string[] = [];
const recordSchema = z.record(z.string(), z.unknown());
const QUALITY_AGGREGATE_TIMEOUT_MS = 30_000;

function write(root: string, file: string, content: string): void {
  const destination = join(root, file);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, content);
}

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "adapter-policy-"));
  roots.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const file of [
    ".gitignore",
    ".oxlintrc.json",
    ".oxfmtrc.json",
    "package.json",
    ".github/workflows/ci.yml",
    "tsconfig.json",
    "tsconfig.build.json",
    "tsconfig.declarations.json",
    "examples/interactive-visualizer/tsconfig.json",
    "docs/quality-exceptions.md",
    "scripts/check-policy.mjs",
    "scripts/check-directives.mjs",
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
  ]) {
    const destination = join(root, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(source, file), destination);
  }
  symlinkSync(join(source, "node_modules"), join(root, "node_modules"), "junction");
  write(root, "cli.d.ts", "export declare const version: string;\n");
  write(
    root,
    "__tests__/fixtures/android-keyring-binding.d.cts",
    "declare const binding: object; export = binding;\n",
  );
  write(root, "example.ts", "export const value = 1;\n");
  write(root, "quality-exceptions.json", "[]\n");
  write(root, "examples/interactive-visualizer/src/example.ts", "export const value = 1;\n");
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

function check(root: string) {
  return spawnSync(process.execPath, [resolve(root, "scripts/check-policy.mjs")], {
    cwd: root,
    encoding: "utf8",
  });
}

function lint(root: string, file: string) {
  return spawnSync(
    process.execPath,
    [join(root, "node_modules/oxlint/bin/oxlint"), "--deny-warnings", "--format=agent", file],
    { cwd: root, encoding: "utf8" },
  );
}

function quality(root: string) {
  return spawnSync(process.execPath, [join(root, "scripts/check.mjs"), "quality"], {
    cwd: root,
    encoding: "utf8",
  });
}

function formattedRepository(): string {
  const root = repository();
  execFileSync(process.execPath, [resolve("node_modules/oxfmt/bin/oxfmt"), "--write", "."], {
    cwd: root,
  });
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("quality policy", () => {
  it(
    "runs the actual quality aggregate on a valid reduced compiler and policy graph",
    {
      timeout: QUALITY_AGGREGATE_TIMEOUT_MS,
    },
    () => {
      const result = quality(formattedRepository());
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    },
  );

  it.each([
    ["lint", "debugger;\nexport const value = 1;\n", "no-debugger", "lint"],
    [
      "semantic",
      "export function parse(text: string): string {\n  return JSON.parse(text);\n}\n",
      "no-unsafe-return",
      "lint",
    ],
    ["compiler", 'export const value: number = "wrong";\n', "TS2322", "typecheck:all"],
    ["formatter", "export const value=1;\n", "example.ts", "format:check"],
    [
      "policy",
      "export const value = 1;\n",
      "Unclassified nested quality configuration",
      "check:policy",
    ],
  ])(
    "propagates a real %s failure through the quality aggregate",
    { timeout: QUALITY_AGGREGATE_TIMEOUT_MS },
    (fault, sourceText, diagnostic, gate) => {
      const root = formattedRepository();
      write(root, "example.ts", sourceText);
      if (fault === "policy") {
        write(root, ".prettierignore", "example.ts\n");
      }
      const result = quality(root);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
      expect(`${result.stdout}\n${result.stderr}`).toContain(diagnostic);
      expect(result.stdout).toContain(`[check] ${gate}: exit 1`);
      expect(result.stdout).toContain("[check] check:directives: exit 0");
      expect(result.stdout).toContain(`[check] check:policy: exit ${fault === "policy" ? 1 : 0}`);
      expect(result.stdout).toContain(
        `[check] typecheck:all: exit ${fault === "compiler" ? 1 : 0}`,
      );
      expect(result.stdout).toContain("[check] interactive-visualizer: exit 0");
      expect(result.stdout).toContain(`[check] build: exit ${fault === "compiler" ? 1 : 0}`);
      expect(result.stdout).toContain("[check] declarations: exit 0");
      expect(result.stdout).toContain(
        `[check] format:check: exit ${fault === "formatter" ? 1 : 0}`,
      );
      expect(result.stdout).toContain(
        `[check] lint: exit ${fault === "lint" || fault === "semantic" ? 1 : 0}`,
      );
      expect(result.stdout).toContain("[check] check:cache-schema: exit 0");
      expect(result.stdout).toContain("[check] check:browser: exit 0");
    },
  );

  it("accepts comments in the Oxlint configuration", () => {
    const root = repository();
    const file = ".oxlintrc.json";
    write(
      root,
      file,
      `// Repository lint configuration\n${readFileSync(join(root, file), "utf8")}`,
    );
    const result = check(root);
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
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
            '"./sampling-handler.ts",',
            '"example.ts", "./sampling-handler.ts",',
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
          const patterns = z.array(z.string()).parse(config.ignorePatterns);
          return { ...config, ignorePatterns: [...patterns, "**/*.ts"] };
        }),
      "Unclassified formatter ignore pattern",
    ],
    [
      "compiler strictness",
      (root: string) =>
        updateJson(root, "tsconfig.json", (config) => {
          const options = recordSchema.parse(config.compilerOptions);
          return { ...config, compilerOptions: { ...options, strict: false } };
        }),
      "compilerOptions.strict",
    ],
    [
      "build compiler strictness",
      (root: string) =>
        updateJson(root, "tsconfig.build.json", (config) => {
          const options = recordSchema.parse(config.compilerOptions);
          return { ...config, compilerOptions: { ...options, noUncheckedIndexedAccess: false } };
        }),
      "tsconfig.build.json compilerOptions.noUncheckedIndexedAccess",
    ],
    [
      "reduced native lint scope",
      (root: string) =>
        updateJson(root, "package.json", (config) => {
          const scripts = recordSchema.parse(config.scripts);
          return { ...config, scripts: { ...scripts, lint: "oxlint --deny-warnings scripts" } };
        }),
      "Required acceptance script lint",
    ],
    [
      "short-circuiting tests",
      (root: string) =>
        updateJson(root, "package.json", (config) => {
          const scripts = recordSchema.parse(config.scripts);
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
          readFileSync(file, "utf8").replace("npm run check:quality", "npm run lint:quality"),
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
          const options = recordSchema.parse(config.compilerOptions);
          return { ...config, compilerOptions: { ...options, checkJs: false } };
        }),
      "compilerOptions.checkJs",
    ],
    [
      "unchecked declarations",
      (root: string) =>
        updateJson(root, "tsconfig.declarations.json", (config) => {
          const options = recordSchema.parse(config.compilerOptions);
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
          const devDependencies = recordSchema.parse(config.devDependencies);
          delete devDependencies.typescript;
          return { ...config, devDependencies };
        }),
      "Canonical TypeScript compiler devDependency is missing",
    ],
    [
      "removed tsrs lint backend",
      (root: string) =>
        updateJson(root, "package.json", (config) => {
          const devDependencies = recordSchema.parse(config.devDependencies);
          delete devDependencies.tsrs;
          return { ...config, devDependencies };
        }),
      "Type-aware lint backend devDependency tsrs is missing",
    ],
    [
      "legacy backend alongside tsrs",
      (root: string) =>
        updateJson(root, "package.json", (config) => {
          const devDependencies = recordSchema.parse(config.devDependencies);
          return {
            ...config,
            devDependencies: { ...devDependencies, "oxlint-tsgolint": "7.0.2007" },
          };
        }),
      "Use tsrs as the only type-aware lint backend",
    ],
  ])("rejects %s", (_name, mutate, diagnostic) => {
    const root = repository();
    mutate(root);
    const result = check(root);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(diagnostic);
  });

  it.each(["sampling-handler.ts", "__tests__/runtime/sampling-handler.test.ts"])(
    "allows the supported native sampling types in %s",
    (file) => {
      const root = repository();
      write(
        root,
        file,
        'import type { CreateMessageRequest, CreateMessageResult, ModelPreferences, SamplingMessage, SamplingMessageContentBlock } from "@modelcontextprotocol/client";\nexport type SamplingBridge = [CreateMessageRequest, CreateMessageResult, ModelPreferences, SamplingMessage, SamplingMessageContentBlock];\n',
      );
      const result = lint(root, file);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    },
  );

  it.each([
    ["sampling-handler.ts", "./other.ts", "ModelPreferences"],
    ["__tests__/runtime/sampling-handler.test.ts", "../../other.ts", "ModelPreferences"],
    ["sampling-handler.ts", "@modelcontextprotocol/client", "ModelHint"],
    ["__tests__/runtime/sampling-handler.test.ts", "@modelcontextprotocol/client", "ModelHint"],
    ["nested/sampling-handler.ts", "@modelcontextprotocol/client", "ModelPreferences"],
    ["probe.ts", "@modelcontextprotocol/client", "ModelPreferences"],
  ])("rejects deprecated %s imports from %s named %s", (file, origin, name) => {
    const root = repository();
    write(
      root,
      "other.ts",
      "/** @deprecated Native SDK types only. */\nexport type ModelPreferences = string;\n",
    );
    write(root, file, `import type { ${name} } from "${origin}";\nexport type Probe = ${name};\n`);
    const result = lint(root, file);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stdout).toContain(`${file}:2:`);
    expect(result.stdout).toContain("typescript(no-deprecated)");
  });

  it("counts actual imported compiler members outside configured root globs", () => {
    const root = repository();
    write(root, "uncovered/feature.ts", "export const value = 1;\n");
    write(root, "example.ts", 'export { value } from "./uncovered/feature.ts";\n');
    const result = check(root);
    expect(result.status, result.stderr).toBe(0);
  });
});
