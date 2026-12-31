import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SUBPROCESS_TEST_TIMEOUT_MS,
  checkPolicy,
  createPolicyRepositorySuite,
  replaceRepoFile,
  writeRepoFile,
} from "./policy-fixture.ts";

const mutateWorkflow =
  (file: string, search: string | RegExp, replacement: string | ((match: string) => string)) =>
  (root: string) =>
    replaceRepoFile(root, `.github/workflows/${file}`, search, replacement);

function writeProbeWorkflow(root: string, jobLines: readonly string[]): void {
  writeRepoFile(
    root,
    ".github/workflows/probe.yml",
    ["name: Probe", "on: push", "jobs:", ...jobLines, ""].join("\n"),
  );
}

function numberedLines(count: number, prefix = ""): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}line-${index + 1}`);
}

describe("workflow pins, heredocs, and CI acceptance policy", () => {
  const withPolicyRepository = createPolicyRepositorySuite();
  it(
    "accepts image digest pins and ignores heredoc data in workflows and non-heredoc shell syntax",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async () => {
      const result = await withPolicyRepository((root) => {
        const digest = "a".repeat(64);
        writeProbeWorkflow(root, [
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
        ]);
        writeRepoFile(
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
        return checkPolicy(root);
      });
      expect(result.status, result.stderr).toBe(0);
    },
  );

  it.each([
    [
      "missing full CI quality acceptance",
      mutateWorkflow("ci.yml", "npm run check:quality", "npm run lint:agent"),
      "Required independent CI step is missing or changed",
    ],
    [
      "swallowed CI quality status",
      mutateWorkflow("ci.yml", "npm run check:quality", "npm run check:quality || true"),
      "Required independent CI step is missing or changed",
    ],
    [
      "shared automation inside required native source scope",
      mutateWorkflow("ci.yml", /path: automation/gu, "path: extension/automation"),
      "CI quality must check the extension checkout with shared automation as a sibling",
    ],
    [
      "unverified npx lockfile-lint in CI",
      (root: string) =>
        appendFileSync(
          join(root, ".github/workflows/ci.yml"),
          "\n          npx -y lockfile-lint@5.1.1 --path package-lock.json\n",
        ),
      "CI workflow must not download unverified lockfile-lint via npx -y",
    ],
    [
      "missing lockfile registry check in CI",
      mutateWorkflow("ci.yml", "run: node scripts/check-lockfile-registry.mjs", "run: true"),
      "Required independent CI step is missing or changed: run: node scripts/check-lockfile-registry.mjs",
    ],
    [
      "unpinned third-party action SHA",
      mutateWorkflow(
        "ci.yml",
        "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
        "actions/checkout@v7",
      ),
      "must pin external action or reusable workflow to a 40-character commit SHA: actions/checkout@v7",
    ],
    [
      "unpinned action in a flow-style step",
      (root: string) =>
        writeProbeWorkflow(root, [
          "  probe:",
          "    runs-on: ubuntu-latest",
          '    steps: [{name: Checkout, "uses": "actions/checkout@v7"}]',
        ]),
      "Workflow .github/workflows/probe.yml:6 must pin external action or reusable workflow to a 40-character commit SHA: actions/checkout@v7",
    ],
    [
      "floating read-only shared workflow",
      mutateWorkflow("ci.yml", /(resolve-hosts\.yml@)[a-f0-9]{40}/u, "$1main"),
      "must pin external action or reusable workflow to a 40-character commit SHA: fitchmultz/.github/.github/workflows/resolve-hosts.yml@main",
    ],
    [
      "lost npm version queue",
      mutateWorkflow("npm-version.yml", "queue: max", "queue: unknown"),
      "npm version requires queue: max and cancel-in-progress: false",
    ],
    [
      "different shared automation SHA for npm version reconciliation",
      mutateWorkflow(
        "npm-version.yml",
        /npm-release-bump\.yml@[a-f0-9]{40}/u,
        (pin) => `${pin.slice(0, -1)}${pin.endsWith("0") ? "1" : "0"}`,
      ),
      "Shared automation workflow calls must use the same commit SHA",
    ],
    [
      "different shared automation SHA in a CI checkout",
      mutateWorkflow(
        "ci.yml",
        "repository: fitchmultz/.github\n          ref: ${{ needs.resolve.outputs.automation-ref }}",
        'Repository: "  FitchMultz/.GitHub  "\n          Ref: 52fc7aad0cc8e2d99e4361a89f2b261a6c77ffb6',
      ),
      "Shared automation workflow calls must use the same commit SHA",
    ],
    [
      "different shared automation SHA passed to local release qualification",
      mutateWorkflow(
        "npm-release.yml",
        "uses: ./.github/workflows/release-qualification.yml\n    with:\n      automation-ref: ${{ needs.plan.outputs.automation-ref }}",
        "uses: ./.github/workflows/release-qualification.yml\n    with:\n      AUTOMATION-REF: 52fc7aad0cc8e2d99e4361a89f2b261a6c77ffb6",
      ),
      "Shared automation workflow calls must use the same commit SHA",
    ],
    [
      "different shared automation SHA in the expectation forwarded to the host resolver",
      mutateWorkflow("ci.yml", 'default: ""', "default: 52fc7aad0cc8e2d99e4361a89f2b261a6c77ffb6"),
      "Shared automation workflow calls must use the same commit SHA",
    ],
    [
      "automation checkout from a job that does not resolve the shared revision",
      mutateWorkflow(
        "ci.yml",
        "ref: ${{ needs.resolve.outputs.automation-ref }}",
        "ref: ${{ needs.changes.outputs.automation-ref }}",
      ),
      "shared automation checkout requires a full commit SHA or a resolved automation ref",
    ],
    [
      "service image without a digest",
      (root: string) =>
        writeProbeWorkflow(root, [
          "  probe:",
          "    runs-on: ubuntu-latest",
          "    services:",
          "      db:",
          '        "image" : postgres:18',
          "    steps:",
          "      - run: true",
        ]),
      "must pin container image to a SHA-256 digest: postgres:18",
    ],
    [
      "container image without a digest in a flow mapping",
      (root: string) =>
        writeProbeWorkflow(root, [
          "  probe: {runs-on: ubuntu-latest, container: {image: 'node:26'}, steps: [{run: true}]}",
        ]),
      "Workflow .github/workflows/probe.yml:4 must pin container image to a SHA-256 digest: node:26",
    ],
    [
      "plain numeric container image without a digest",
      (root: string) =>
        writeProbeWorkflow(root, [
          "  probe:",
          "    runs-on: ubuntu-latest",
          "    container: 123",
          "    steps: [{run: true}]",
        ]),
      "Workflow .github/workflows/probe.yml:6 must pin container image to a SHA-256 digest: 123",
    ],
    [
      "oversized inline shell heredoc in CI workflow",
      (root: string) =>
        appendFileSync(
          join(root, ".github/workflows/ci.yml"),
          `\n      - name: Oversized heredoc\n        run: |\n          cat <<'EOF'\n${numberedLines(16, "          ").join("\n")}\n          EOF\n`,
        ),
      "Inline shell heredoc in .github/workflows/ci.yml:",
    ],
    [
      "oversized second heredoc with an escaped delimiter",
      (root: string) =>
        writeRepoFile(
          root,
          "scripts/probe.sh",
          `cat <<FIRST <<\\EOF # <<IGNORED\none\nFIRST\n${numberedLines(16).join("\n")}\nEOF\n`,
        ),
      "Inline shell heredoc in scripts/probe.sh:1 has 16 lines (limit 15)",
    ],
    [
      "oversized quoted heredoc in a continued workflow command with an env-wrapped shell",
      (root: string) =>
        writeProbeWorkflow(root, [
          "  probe:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - shell: /usr/bin/env bash {0}",
          "        run: |",
          '          output="$(cat \\',
          "            <<'END'-DOC",
          ...numberedLines(16, "          "),
          "          END-DOC",
          '          )"',
        ]),
      "Inline shell heredoc in .github/workflows/probe.yml:10 has 16 lines (limit 15)",
    ],
    [
      "oversized heredoc in a quoted run scalar",
      (root: string) => {
        const script = ["cat <<'EOF'", ...Array<string>(16).fill("text"), "EOF", ""].join("\n");
        writeProbeWorkflow(root, [
          "  probe:",
          "    runs-on: ubuntu-latest",
          `    steps: [{run: ${JSON.stringify(script)}}]`,
        ]);
      },
      "Inline shell heredoc in .github/workflows/probe.yml:6 has 16 lines (limit 15)",
    ],
  ])("rejects %s", { timeout: SUBPROCESS_TEST_TIMEOUT_MS }, async (_name, mutate, diagnostic) => {
    const result = await withPolicyRepository((root) => {
      mutate(root);
      return checkPolicy(root);
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(diagnostic);
  });
});
