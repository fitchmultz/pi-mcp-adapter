import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  SUBPROCESS_TEST_TIMEOUT_MS,
  checkPolicy,
  createPolicyRepositorySuite,
  replaceRepoFile,
  runOxlint,
  updateJson,
  writeRepoFile,
} from "./policy-fixture.ts";

const mutateLintConfig = (search: string, replacement: string) => (root: string) =>
  replaceRepoFile(root, ".oxlintrc.json", search, replacement);

describe("lint, formatter, and sampling policy", () => {
  const withPolicyRepository = createPolicyRepositorySuite();
  it(
    "accepts comments in the Oxlint configuration",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async () => {
      const result = await withPolicyRepository((root) => {
        const file = ".oxlintrc.json";
        writeRepoFile(
          root,
          file,
          `// Repository lint configuration\n${readFileSync(join(root, file), "utf8")}`,
        );
        return checkPolicy(root);
      });
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it.each([
    [
      "bulk suppressions",
      (root: string) => writeRepoFile(root, "oxlint-suppressions.json", "{}\n"),
      "Bulk lint suppressions are not permitted",
    ],
    [
      "disabled type-aware lint",
      mutateLintConfig('"typeAware": true', '"typeAware": false'),
      "Oxlint options.typeAware",
    ],
    [
      "enabled Oxlint typeCheck",
      mutateLintConfig('"typeCheck": false', '"typeCheck": true'),
      "Oxlint options.typeCheck",
    ],
    [
      "source omitted from native lint",
      mutateLintConfig('"ignorePatterns": [', '"ignorePatterns": ["example.ts",'),
      "Maintained source is absent from native lint: example.ts",
    ],
    [
      "expanded sampling scope",
      mutateLintConfig('"./sampling-handler.ts"', '"example.ts", "./sampling-handler.ts"'),
      "QX-017 sampling files",
    ],
    [
      "expanded sampling declarations",
      mutateLintConfig('"ModelPreferences",', '"ModelPreferences", "ModelHint",'),
      "QX-017 sampling declarations",
    ],
    [
      "unrecorded sampling exception",
      (root: string) => writeRepoFile(root, "docs/quality-exceptions.md", "# Quality exceptions\n"),
      "Missing quality exception record: QX-017",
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
      "nested config",
      (root: string) => writeRepoFile(root, "scripts/.oxlintrc.json", "{}\n"),
      "Unclassified nested quality configuration",
    ],
    [
      "lint ignore file",
      (root: string) => writeRepoFile(root, ".oxlintignore", "**/*.ts\n"),
      "Unclassified nested quality configuration",
    ],
    [
      "implicit formatter ignore file",
      (root: string) => writeRepoFile(root, ".prettierignore", "example.ts\n"),
      "Unclassified nested quality configuration",
    ],
    [
      "Git-ignored implicit formatter ignore file",
      (root: string) => {
        appendFileSync(join(root, ".gitignore"), "\n.prettierignore\n");
        writeRepoFile(root, ".prettierignore", "example.ts\n");
      },
      "Unclassified ignored source or quality configuration",
    ],
  ])("rejects %s", { timeout: SUBPROCESS_TEST_TIMEOUT_MS }, async (_name, mutate, diagnostic) => {
    const result = await withPolicyRepository((root) => {
      mutate(root);
      return checkPolicy(root);
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(diagnostic);
  });

  it(
    "allows the supported native sampling types in allowed files",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async () => {
      const result = await withPolicyRepository((root) => {
        const files = ["sampling-handler.ts", "__tests__/runtime/sampling-handler.test.ts"];
        for (const file of files) {
          const names =
            file === "sampling-handler.ts"
              ? "CreateMessageRequest, CreateMessageResult, ModelPreferences, SamplingMessage, SamplingMessageContentBlock"
              : "CreateMessageRequest, ModelPreferences";
          writeRepoFile(
            root,
            file,
            `import type { ${names} } from "@modelcontextprotocol/client";\nexport type SamplingBridge = [${names}];\n`,
          );
        }
        return runOxlint(root, files);
      });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    },
  );

  it(
    "rejects deprecated imports outside the narrow sampling allowance",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async () => {
      const cases: readonly (readonly [string, string, string])[] = [
        ["sampling-handler.ts", "./other.ts", "ModelPreferences"],
        ["__tests__/runtime/sampling-handler.test.ts", "../../other.ts", "ModelPreferences"],
        ["nested/sampling-handler.ts", "@modelcontextprotocol/client", "ModelPreferences"],
        ["probe.ts", "@modelcontextprotocol/client", "ModelPreferences"],
      ];
      const hintFiles = ["sampling-handler.ts", "__tests__/runtime/sampling-handler.test.ts"];
      const [result, hintResult] = await Promise.all([
        withPolicyRepository((root) => {
          writeRepoFile(
            root,
            "other.ts",
            "/** @deprecated Native SDK types only. */\nexport type ModelPreferences = string;\n",
          );
          for (const [file, origin, name] of cases) {
            writeRepoFile(
              root,
              file,
              `import type { ${name} } from "${origin}";\nexport type Probe = ${name};\n`,
            );
          }
          return runOxlint(
            root,
            cases.map(([file]) => file),
          );
        }),
        withPolicyRepository((root) => {
          for (const file of hintFiles) {
            writeRepoFile(
              root,
              file,
              'import type { ModelHint } from "@modelcontextprotocol/client";\nexport type Probe = ModelHint;\n',
            );
          }
          return runOxlint(root, hintFiles);
        }),
      ]);

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
      for (const [file] of cases) {
        expect(result.stdout).toContain(`${file}:2:`);
      }
      expect(result.stdout).toContain("typescript(no-deprecated)");

      expect(hintResult.status, `${hintResult.stdout}\n${hintResult.stderr}`).toBe(1);
      for (const file of hintFiles) {
        expect(hintResult.stdout).toContain(`${file}:2:`);
      }
      expect(hintResult.stdout).toContain("typescript(no-deprecated)");
    },
  );
});
