import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkDirectives } from "../../scripts/check-directives.mjs";

const checker = fileURLToPath(new URL("../../scripts/check-directives.mjs", import.meta.url));
const negativeTest = "__tests__/fixtures/published-types-consumer.test-d.mts";

function checkSource(file: string, source: string): { status: number; stderr: string } {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "adapter-directives-")));
  try {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), source);
    writeFileSync(join(cwd, "quality-exceptions.json"), "[]");
    return checkDirectives({ cwd, files: [file] });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("directive policy", () => {
  it("discovers files via git ls-files when invoked through the CLI entrypoint", () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "adapter-directives-cli-")));
    try {
      execFileSync("git", ["init", "-q"], { cwd });
      writeFileSync(join(cwd, "bad.ts"), "// @ts-ignore nope\nexport const x = 1;\n");
      writeFileSync(join(cwd, "quality-exceptions.json"), "[]\n");
      const result = spawnSync(process.execPath, [checker], { cwd, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("bad.ts:1: TypeScript error suppression");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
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
        "// @TS-IGNORE and @TS-EXPECT-ERROR are not compiler directives.",
      ].join("\n"),
    );
    const negatives = [
      negativeTest,
      "__tests__/oauth-config.test-d.ts",
      "__tests__/catalog-metadata.test-d.ts",
    ].map((file) =>
      checkSource(
        file,
        '// @ts-expect-error: A string is not assignable to a number.\nconst number: number = "x";\n',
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
      1,
      "// oxlint-disable-next-line no-console -- QX-001: reason\nfoo();\n",
      "lint directive",
    ],
    ["eslint", "src.ts", 1, "/* eslint-disable no-console */\nfoo();\n", "lint directive"],
    ["ignore", "src.ts", 1, "// @ts-ignore reason\nfoo();\n", "TypeScript error suppression"],
    [
      "triple-slash",
      "src.ts",
      1,
      "/// @ts-ignore reason\nfoo();\n",
      "TypeScript error suppression",
    ],
    ["ignore suffix", "src.ts", 1, "// @ts-ignoreXYZ\nfoo();\n", "TypeScript error suppression"],
    ["JSDoc ignore", "src.ts", 1, "/** @ts-ignore */\nfoo();\n", "TypeScript error suppression"],
    ["JSDoc glued", "src.ts", 1, "/**@ts-ignore*/\nfoo();\n", "TypeScript error suppression"],
    ["nocheck", "src.ts", 1, "// @ts-nocheck\nfoo();\n", "TypeScript error suppression"],
    ["JS pragma", "src.cjs", 1, "/// \t@TS-NOCHECK\nfoo();\n", "TypeScript error suppression"],
    [
      "Unicode pragma suffix",
      "src.ts",
      1,
      "// @TS-NOCHECKK\nfoo();\n",
      "TypeScript error suppression",
    ],
    [
      "checked JavaScript negative directive",
      "src.mjs",
      1,
      "//\t@ts-expect-error A checked JavaScript file must report this error.\nMath.sqrt('x');\n",
      "restricted to approved type tests",
    ],
    [
      "negative in implementation",
      "src.ts",
      1,
      "// @ts-expect-error mismatch\nfoo();\n",
      "restricted to approved type tests",
    ],
    [
      "short description",
      negativeTest,
      1,
      "// @ts-expect-error short\nfoo();\n",
      "at least ten characters",
    ],
    [
      "glued description",
      negativeTest,
      1,
      "// @ts-expect-errorThisIsNotADescription\nfoo();\n",
      "at least ten characters",
    ],
    [
      "JSDoc negative in implementation",
      "src.ts",
      1,
      "/** @ts-expect-error no description */\nfoo();\n",
      "restricted to approved type tests",
    ],
    [
      "JSDoc short description",
      negativeTest,
      1,
      "/** @ts-expect-error short */\nfoo();\n",
      "at least ten characters",
    ],
    [
      "directive inside a template expression",
      "template.ts",
      2,
      "const text = `${(() => {\n// @ts-ignore mismatch\nreturn 1;\n})()}`;\n",
      "TypeScript error suppression",
    ],
    [
      "directive at the end of a block comment",
      "block.ts",
      2,
      "/* notes\n @ts-ignore */\nfoo();\n",
      "TypeScript error suppression",
    ],
  ])("rejects %s", (_name, file, line, source, diagnostic) => {
    const result = checkSource(file, source);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${file}:${line}:`);
    expect(result.stderr).toContain(diagnostic);
  });

  it.each(["\n", "\r\n", "\r", "\u2028", "\u2029"])(
    "finds a TypeScript directive after a %j line break in a JSDoc comment",
    (lineBreak) => {
      const result = checkSource(
        "block.ts",
        `/** Notes${lineBreak} * @ts-ignore */${lineBreak}Math.sqrt('x');\n`,
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("block.ts:2: TypeScript error suppression");
    },
  );

  it.each([
    "/* oxlint-disable */",
    "// oxlint-disable-next-line typescript/ban-ts-comment",
    "/* eslint-disable typescript/ban-ts-comment */",
  ])("cannot be turned off with %s", (disable) => {
    const result = checkSource("file.ts", `${disable}\n// @ts-ignore\nMath.sqrt('x');\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("file.ts:1: lint directive is not authorized");
    expect(result.stderr).toContain("file.ts:2: TypeScript error suppression");
  });

  it("fails if a maintained source cannot be parsed", () => {
    const result = checkSource("broken.ts", "const = ;");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("broken.ts: parse error:");
  });
});
