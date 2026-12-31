import { describe, expect, it } from "vitest";
import {
  QUALITY_AGGREGATE_TIMEOUT_MS,
  createPolicyRepositorySuite,
  runQualityAggregate,
  writeRepoFile,
} from "./policy-fixture.ts";

describe("quality aggregate policy", () => {
  const withPolicyRepository = createPolicyRepositorySuite();
  it(
    "runs the actual quality aggregate on a valid reduced compiler and policy graph",
    { timeout: QUALITY_AGGREGATE_TIMEOUT_MS },
    async () => {
      const result = await withPolicyRepository((root) => runQualityAggregate(root));
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    },
  );

  it(
    "propagates real lint, semantic, compiler, formatter, and policy failures through the quality aggregate",
    { timeout: QUALITY_AGGREGATE_TIMEOUT_MS },
    async () => {
      const result = await withPolicyRepository((root) => {
        writeRepoFile(
          root,
          "example.ts",
          'debugger;\nexport const value: number="wrong";\nexport function parse(text: string): string { return JSON.parse(text); }\n',
        );
        writeRepoFile(root, ".prettierignore", "unrelated.ts\n");
        return runQualityAggregate(root);
      });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
      const combined = `${result.stdout}\n${result.stderr}`;
      expect(combined).toContain("no-debugger");
      expect(combined).toContain("no-unsafe-return");
      expect(combined).toContain("TS2322");
      expect(combined).toContain("example.ts");
      expect(combined).toContain("Unclassified nested quality configuration");
      for (const line of [
        "[check] lint: exit 1",
        "[check] typecheck:all: exit 1",
        "[check] build: exit 2",
        "[check] format:check: exit 1",
        "[check] check:policy: exit 1",
        "[check] check:directives: exit 0",
        "[check] check:size: exit 0",
        "[check] check:waivers: exit 0",
        "[check] lint:shell: exit 0",
        "[check] interactive-visualizer: exit 0",
        "[check] declarations: exit 0",
        "[check] check:cache-schema: exit 0",
        "[check] check:browser: exit 0",
      ]) {
        expect(result.stdout).toContain(line);
      }
    },
  );
});
