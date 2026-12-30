#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  readStandardsRecord,
  verifyStandardsRecord,
  verifyWorkflowPinsAndHeredocs,
} from "./policy-workflow-checks.mjs";

const root = process.cwd();
const recordSchema = z.record(z.string(), z.unknown());
const compilerConfigSchema = z.object({
  compilerOptions: recordSchema,
  files: z.array(z.string()),
});
const generatedPatterns = new Set([
  "dist/**",
  "dist.staging*/**",
  "conformance/results/**",
  "app-bridge.bundle.js",
  "host-browser.bundle.js",
  "examples/interactive-visualizer/dist/**",
]);
const ignorePatterns = new Set([
  ...generatedPatterns,
  "node_modules/**",
  "examples/interactive-visualizer/node_modules/**",
]);
const compilerMinimum = {
  strict: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noImplicitReturns: true,
  noFallthroughCasesInSwitch: true,
  noImplicitOverride: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noPropertyAccessFromIndexSignature: true,
  allowUnusedLabels: false,
  allowUnreachableCode: false,
  isolatedDeclarations: false,
  verbatimModuleSyntax: true,
  erasableSyntaxOnly: true,
  noUncheckedSideEffectImports: true,
  forceConsistentCasingInFileNames: true,
  noCheck: false,
};
const strictFamily = [
  "alwaysStrict",
  "noImplicitAny",
  "noImplicitThis",
  "strictBindCallApply",
  "strictBuiltinIteratorReturn",
  "strictFunctionTypes",
  "strictNullChecks",
  "strictPropertyInitialization",
  "useUnknownInCatchVariables",
];
/** @param {string} path @returns {unknown} */
function readJson(path) {
  return JSON.parse(readFileSync(join(root, path), "utf8"));
}

/** @param {string} name @param {unknown} actual @param {unknown} expected */
function requireEqual(name, actual, expected) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(`Unexpected value for ${name}`);
  }
}

/** @param {string[]} args */
function oxlint(args) {
  return execFileSync(process.execPath, [join(root, "node_modules/oxlint/bin/oxlint"), ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

/** @param {string} file */
function isMaintainedSource(file) {
  return (
    /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) &&
    file !== "app-bridge.bundle.js" &&
    file !== "host-browser.bundle.js"
  );
}

/** @param {Record<string, unknown>} rootRules @param {{ files: string[], rules: Record<string, unknown> }[]} overrides */
function verifySamplingAllowance(rootRules, overrides) {
  // QX-017 is the only configuration exception to the deprecation rule.
  const sampling = overrides.filter(({ rules }) => rules["typescript/no-deprecated"] !== undefined);
  const [profile] = sampling;
  if (rootRules["typescript/no-deprecated"] !== "deny" || sampling.length !== 1 || !profile) {
    throw new Error("QX-017 must leave deprecation checks active outside the sampling allowance");
  }
  requireEqual("QX-017 sampling files", [...profile.files].sort(), [
    "__tests__/runtime/sampling-handler.test.ts",
    "sampling-handler.ts",
  ]);
  requireEqual("QX-017 sampling declarations", profile.rules["typescript/no-deprecated"], [
    "deny",
    {
      allow: [
        {
          from: "package",
          package: "@modelcontextprotocol/client",
          name: [
            "CreateMessageRequest",
            "CreateMessageResult",
            "ModelPreferences",
            "SamplingMessage",
            "SamplingMessageContentBlock",
          ],
        },
      ],
    },
  ]);
  if (!readFileSync(join(root, "docs/quality-exceptions.md"), "utf8").includes("## QX-017:")) {
    throw new Error("Missing quality exception record: QX-017");
  }
}

/** @param {string[]} files */
function verifyLintCoverage(files) {
  if (existsSync(join(root, "oxlint-suppressions.json"))) {
    throw new Error("Bulk lint suppressions are not permitted");
  }
  // Let Oxlint load and resolve its own config, including JSONC and extends.
  const { options, rules, overrides } = z
    .object({
      options: recordSchema,
      rules: recordSchema,
      overrides: z.array(z.object({ files: z.array(z.string()), rules: recordSchema })),
    })
    .parse(JSON.parse(oxlint(["--print-config"])));
  requireEqual("Oxlint options.typeAware", options["typeAware"], true);
  requireEqual("Oxlint options.typeCheck", options["typeCheck"], false);
  requireEqual("Oxlint options.denyWarnings", options["denyWarnings"], true);
  requireEqual(
    "Oxlint options.reportUnusedDisableDirectives",
    options["reportUnusedDisableDirectives"],
    "deny",
  );
  requireEqual(
    "Oxlint options.respectEslintDisableDirectives",
    options["respectEslintDisableDirectives"],
    false,
  );
  verifySamplingAllowance(rules, overrides);
  const linted = new Set(
    oxlint(["--debug=files", "."])
      .trimEnd()
      .split(/\r?\n/u)
      .map((file) => resolve(root, file)),
  );
  const missing = files.filter(
    (file) => isMaintainedSource(file) && !linted.has(resolve(root, file)),
  );
  if (missing.length > 0) {
    throw new Error(`Maintained source is absent from native lint: ${missing.join(", ")}`);
  }
}

function verifyFormatterCoverage() {
  // Oxfmt has no matched-file listing. Allow only ignores for known generated output and dependencies.
  const config = z.object({ ignorePatterns: z.array(z.string()).default([]) });
  for (const pattern of config.parse(readJson(".oxfmtrc.json")).ignorePatterns) {
    if (!ignorePatterns.has(pattern)) {
      throw new Error(`Unclassified formatter ignore pattern: ${pattern}`);
    }
  }
}

/** @param {string} project */
function resolvedCompilerConfig(project) {
  const output = execFileSync(
    process.execPath,
    [join(root, "scripts/tsc.mjs"), "--showConfig", "-p", project],
    { cwd: root, encoding: "utf8" },
  );
  return compilerConfigSchema.parse(JSON.parse(output));
}

/** @param {string} project @param {Record<string, unknown>} options @param {boolean} javascript */
function verifyCompilerOptions(project, options, javascript) {
  for (const [key, expected] of Object.entries(compilerMinimum)) {
    requireEqual(`${project} compilerOptions.${key}`, options[key], expected);
  }
  for (const key of strictFamily) {
    if (options[key] === false) {
      throw new Error(`${project} compilerOptions.${key} disables a strict option`);
    }
  }
  if (javascript) {
    requireEqual(`${project} compilerOptions.allowJs`, options["allowJs"], true);
    requireEqual(`${project} compilerOptions.checkJs`, options["checkJs"], true);
  }
}

/** @param {string} project */
function resolvedProjectFiles(project) {
  return execFileSync(
    process.execPath,
    [join(root, "scripts/tsc.mjs"), "--listFilesOnly", "-p", project],
    { cwd: root, encoding: "utf8" },
  )
    .split(/\r?\n/u)
    .filter((file) => file !== "")
    .map((file) => resolve(root, file));
}

/** @returns {string[]} */
function repositoryFiles() {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file !== "" && existsSync(join(root, file)));
}

/** @param {string[]} files */
function verifyNestedConfigs(files) {
  const fileSet = new Set(files);
  for (const file of files) {
    if (file === "CLAUDE.md" || file.endsWith("/CLAUDE.md")) {
      const sibling = `${file.slice(0, -"CLAUDE.md".length)}AGENTS.md`;
      if (fileSet.has(sibling)) {
        throw new Error(`Shadowed instruction file alongside ${sibling}: ${file}`);
      }
    }
    if (
      /\/(?:\.oxlintrc|\.oxfmtrc)(?:\.|$)/u.test(file) ||
      /(?:^|\/)(?:oxlint|oxfmt)\.config\.[cm]?[jt]s$/u.test(file) ||
      /(?:^|\/)\.(?:oxlintignore|oxfmtignore|eslintignore|prettierignore)$/u.test(file)
    ) {
      throw new Error(`Unclassified nested quality configuration: ${file}`);
    }
  }
}

/** @param {string[]} files */
function verifyGitAttributes(files) {
  for (const file of files) {
    if (file.endsWith("/.gitattributes")) {
      throw new Error(`Nested .gitattributes is not permitted: ${file}`);
    }
  }
  for (const line of readFileSync(join(root, ".gitattributes"), "utf8").split(/\r?\n/u)) {
    const entry = line.trim();
    if (entry === "" || entry.startsWith("#")) {
      continue;
    }
    const pattern = /^(\S+)[ \t]+linguist-generated$/u.exec(entry)?.[1];
    if (pattern === undefined || !generatedPatterns.has(pattern)) {
      throw new Error(`Unclassified .gitattributes entry: ${entry}`);
    }
  }
}

function verifyIgnoredSources() {
  const paths = [
    "*.js",
    "*.jsx",
    "*.mjs",
    "*.cjs",
    "*.ts",
    "*.tsx",
    "*.mts",
    "*.cts",
    ".oxlintrc*",
    ".oxfmtrc*",
    "oxlint.config.*",
    "oxfmt.config.*",
    ".oxlintignore",
    ".oxfmtignore",
    ".eslintignore",
    ".prettierignore",
    ":(glob)**/.gitattributes",
    ":!node_modules/**",
    ":!dist/**",
    ":!dist.staging*/**",
    ":!conformance/results/**",
    ":!examples/interactive-visualizer/dist/**",
    ":!examples/interactive-visualizer/node_modules/**",
  ];
  const ignored = execFileSync(
    "git",
    ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...paths],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter(
      (file) => file !== "" && file !== "app-bridge.bundle.js" && file !== "host-browser.bundle.js",
    );
  if (ignored.length > 0) {
    throw new Error(`Unclassified ignored source or quality configuration: ${ignored.join(", ")}`);
  }
}

function verifyRootSkipLibCheckWaiver() {
  const { waivers } = readStandardsRecord(root);
  if (
    !waivers.some(
      ({ id, rule, scope }) =>
        (scope === "tsconfig.json" || scope === ".") &&
        (/\bskipLibCheck\b/iu.test(rule) || id === "tsconfig-root-skiplibcheck"),
    )
  ) {
    throw new Error("tsconfig.json compilerOptions.skipLibCheck requires a standing waiver");
  }
}

/** @param {string[]} files */
function verifyCompilerCoverage(files) {
  const projects = [
    { path: "tsconfig.json", javascript: true, requireNoSkipLibCheck: false },
    { path: "tsconfig.build.json", javascript: false, requireNoSkipLibCheck: true },
    {
      path: "examples/interactive-visualizer/tsconfig.json",
      javascript: true,
      requireNoSkipLibCheck: true,
    },
  ];
  /** @type {Set<string>} */
  const covered = new Set();
  for (const { path, javascript, requireNoSkipLibCheck } of projects) {
    const config = resolvedCompilerConfig(path);
    verifyCompilerOptions(path, config.compilerOptions, javascript);
    if (requireNoSkipLibCheck) {
      requireEqual(
        `${path} compilerOptions.skipLibCheck`,
        config.compilerOptions["skipLibCheck"],
        false,
      );
    } else if (config.compilerOptions["skipLibCheck"] === true) {
      verifyRootSkipLibCheckWaiver();
    }
    for (const file of resolvedProjectFiles(path)) {
      covered.add(file);
    }
  }
  const declarations = resolvedCompilerConfig("tsconfig.declarations.json");
  verifyCompilerOptions("tsconfig.declarations.json", declarations.compilerOptions, false);
  requireEqual(
    "tsconfig.declarations.json compilerOptions.skipLibCheck",
    declarations.compilerOptions["skipLibCheck"],
    false,
  );
  const checkedDeclarations = new Set(resolvedProjectFiles("tsconfig.declarations.json"));
  for (const file of files) {
    if (!isMaintainedSource(file)) {
      continue;
    }
    if (!covered.has(resolve(root, file))) {
      throw new Error(`Maintained source is absent from compiler projects: ${file}`);
    }
    if (/\.d\.(?:ts|mts|cts)$/u.test(file) && !checkedDeclarations.has(resolve(root, file))) {
      throw new Error(`Declaration is absent from the declaration project: ${file}`);
    }
  }
}

function verifyProductionBoundary() {
  for (const file of resolvedProjectFiles("tsconfig.build.json")) {
    const local = file.replaceAll("\\", "/");
    if (
      !local.includes("/node_modules/") &&
      /\/(?:__tests__|conformance)\/|\/scripts\/native-compat\/|\.test(?:-d)?\.[cm]?[jt]sx?$/u.test(
        local,
      )
    ) {
      throw new Error(`Production build depends on test-only or diagnostic source: ${file}`);
    }
  }
}

function verifyAcceptanceScripts() {
  const scripts = z
    .object({ scripts: z.record(z.string(), z.string()) })
    .parse(readJson("package.json")).scripts;
  const required = {
    check: "node scripts/check.mjs all",
    "check:quality": "node scripts/check.mjs quality",
    "check:compat": "node scripts/check.mjs compat",
    test: "node scripts/check.mjs test",
    "test:vitest": "vitest run",
    "test:vitest:compat":
      "vitest run --exclude '__tests__/interactive-visualizer-*.test.ts' --exclude '__tests__/quality/**' --exclude '__tests__/ui-host/**'",
    "test:vitest:extras":
      "vitest run __tests__/interactive-visualizer-*.test.ts __tests__/quality __tests__/ui-host",
    "test:conformance": "bash conformance/run.sh",
    build: "npm run check:cache-schema && node ./scripts/build.mjs",
    "check:cache-schema": "node scripts/generate-metadata-cache-schema.mts --check",
    "check:browser": "node ./scripts/build-host-browser.mjs --check",
    typecheck: "node ./scripts/tsc.mjs --noEmit",
    "typecheck:all": "node ./scripts/typecheck-all.mjs",
    lint: "oxlint --deny-warnings .",
    "lint:shell": "shellcheck conformance/*.sh scripts/check-size.sh",
    "lint:workflows":
      'bash -euo pipefail -c \'sc="$(command -v shellcheck)"; strict=(); for f in .github/workflows/*.yml; do [[ "$f" == ".github/workflows/npm-version.yml" ]] || strict+=("$f"); done; actionlint -shellcheck "$sc" "${strict[@]}"; actionlint -shellcheck "$sc" -ignore \'\\\'\'unexpected key "queue" for "concurrency" section\'\\\'\' .github/workflows/npm-version.yml\'',
    "format:check": "oxfmt --check .",
    "check:directives": "node scripts/check-directives.mjs",
    "check:policy": "node scripts/check-policy.mjs",
    "check:size": "sh scripts/check-size.sh --root . --record .fitchhub/standards-record.json",
    "check:waivers": "node scripts/check-waivers.mjs --probe",
  };
  for (const [name, command] of Object.entries(required)) {
    requireEqual(`Required acceptance script ${name}`, scripts[name], command);
  }
}

function verifyAcceptanceWorkflow() {
  const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const steps = workflow.split(/(?=^      - )/mu);
  const extras = workflow.split("\n  extras:")[1] ?? "";
  if (
    !extras.includes("    defaults:\n      run:\n        working-directory: extension\n") ||
    !extras.includes("          path: extension\n") ||
    !extras.includes("          path: automation\n")
  ) {
    throw new Error(
      "CI quality must check the extension checkout with shared automation as a sibling",
    );
  }
  const build = "${{ !cancelled() && steps.build.outcome == 'success' }}";
  const compatReady = "${{ !cancelled() && steps.extension-npm.outcome == 'success' }}";
  /** @type {ReadonlyArray<readonly [string, string]>} */
  const required = [
    [
      "run: node scripts/check-lockfile-registry.mjs",
      "${{ !cancelled() && steps.gate.outcome == 'success' && needs.changes.outputs.code == 'true' }}",
    ],
    [
      "run: npm audit --omit=dev --audit-level=moderate",
      "${{ !cancelled() && needs.changes.outputs.code == 'true' && steps.install.outcome == 'success' }}",
    ],
    ["run: npm run check:quality", "${{ !cancelled() && steps.host.outcome == 'success' }}"],
    ["run: npm run lint:workflows", "${{ !cancelled() && steps.actionlint.outcome == 'success' }}"],
    ['npm pack --ignore-scripts --pack-destination "$RUNNER_TEMP"', build],
    [
      "run: npm run test:vitest:extras",
      "${{ !cancelled() && steps.build.outcome == 'success' && steps.example-build.outcome == 'success' }}",
    ],
    ["run: npm run test:conformance", "${{ !cancelled() && steps.host.outcome == 'success' }}"],
    ['--host official --target "$version" --output "$RUNNER_TEMP/official-evidence"', compatReady],
    [
      '--host fork --target "$RUNNER_TEMP/fork-package" --output "$RUNNER_TEMP/fork-evidence"',
      compatReady,
    ],
  ];
  for (const [command, condition] of required) {
    if (
      !steps.some(
        (step) =>
          step.split("\n").some((line) => line.trim() === command) &&
          step.includes(`if: ${condition}`),
      )
    ) {
      throw new Error(`Required independent CI step is missing or changed: ${command}`);
    }
  }
  if (!workflow.includes("sha256sum --check -")) {
    throw new Error("CI workflow must verify downloaded actionlint archive checksum");
  }
  if (/npx\s+-y\s+lockfile-lint/u.test(workflow)) {
    throw new Error("CI workflow must not download unverified lockfile-lint via npx -y");
  }
  if (/^\s+continue-on-error:/mu.test(workflow)) {
    throw new Error("Required CI failures must not use continue-on-error");
  }
}

/**
 * @param {string} raw
 * @param {readonly [number, number, number]} minimum
 * @returns {boolean}
 */
function isVersionAtLeast(raw, minimum) {
  const match = /^[~^]?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/u.exec(raw.trim());
  if (match === null) {
    return false;
  }
  const parts = [
    Number.parseInt(match[1] ?? "", 10),
    Number.parseInt(match[2] ?? "", 10),
    Number.parseInt(match[3] ?? "", 10),
  ];
  for (let i = 0; i < 3; i += 1) {
    const actual = parts[i] ?? 0;
    const expected = minimum[i] ?? 0;
    if (actual !== expected) {
      return actual > expected;
    }
  }
  return match[4] === undefined;
}

function verifyToolchainBackend() {
  const pkg = z
    .object({ devDependencies: z.record(z.string(), z.string()) })
    .parse(readJson("package.json"));
  const deps = pkg.devDependencies;
  /** @type {ReadonlyArray<readonly [string, string, readonly [number, number, number]]>} */
  const required = [
    ["typescript", "Canonical TypeScript compiler devDependency", [7, 1, 2]],
    ["oxlint", "Oxlint devDependency", [1, 100, 0]],
    ["oxfmt", "Oxfmt devDependency", [0, 85, 0]],
    ["tsrs", "Type-aware lint backend devDependency tsrs", [7, 1, 0]],
  ];
  for (const [name, label, minimum] of required) {
    const version = deps[name];
    if (version === undefined || version === "") {
      throw new Error(`${label} is missing`);
    }
    if (!isVersionAtLeast(version, minimum)) {
      throw new Error(`${label} version ${version} is below required minimum ${minimum.join(".")}`);
    }
  }
  if (deps["oxlint-tsgolint"] !== undefined) {
    throw new Error("Use tsrs as the only type-aware lint backend");
  }
  for (const artifact of ["node_modules/tsrs/package.json", "node_modules/.bin/tsrs-lint"]) {
    if (!existsSync(join(root, artifact))) {
      throw new Error(`Missing installed tsrs lint backend artifact: ${artifact}`);
    }
  }
}

const checks = {
  "lint coverage": () => verifyLintCoverage(repositoryFiles()),
  "formatter coverage": verifyFormatterCoverage,
  "toolchain backend": verifyToolchainBackend,
  "standards record": () => verifyStandardsRecord(root),
  "workflow pins and heredocs": () => verifyWorkflowPinsAndHeredocs(root, repositoryFiles()),
  "nested configs": () => verifyNestedConfigs(repositoryFiles()),
  "Git attributes": () => verifyGitAttributes(repositoryFiles()),
  "ignored sources": verifyIgnoredSources,
  "compiler projects": () => verifyCompilerCoverage(repositoryFiles()),
  "production classification": verifyProductionBoundary,
  "acceptance scripts": verifyAcceptanceScripts,
  "acceptance workflow": verifyAcceptanceWorkflow,
};
let failed = false;
for (const [name, check] of Object.entries(checks)) {
  try {
    check();
  } catch (error) {
    console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    failed = true;
  }
}
if (failed) {
  process.exitCode = 1;
}
