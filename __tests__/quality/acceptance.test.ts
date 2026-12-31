import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runChecks } from "../../scripts/run-checks.mjs";

function markerStep(
  root: string,
  name: string,
  exitCode: number,
  requires: readonly string[] = [],
) {
  const marker = join(root, `${name}.ran`);
  return {
    name,
    command: process.execPath,
    args: [
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); process.exit(${exitCode});`,
    ],
    requires,
  };
}

it("runs independent checks without short-circuiting and blocks only unmet prerequisites", () => {
  const root = mkdtempSync(join(tmpdir(), "adapter-run-checks-"));
  const logs: string[] = [];
  const errors: string[] = [];
  try {
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    expect(runChecks([markerStep(root, "alpha", 0), markerStep(root, "beta", 0, ["alpha"])])).toBe(
      0,
    );
    expect(readFileSync(join(root, "alpha.ran"), "utf8")).toBe("ran");
    expect(readFileSync(join(root, "beta.ran"), "utf8")).toBe("ran");

    const status = runChecks([
      markerStep(root, "first", 1),
      markerStep(root, "dependent", 0, ["first"]),
      markerStep(root, "independent", 0),
    ]);
    expect(status).toBe(1);
    expect(existsSync(join(root, "first.ran"))).toBe(true);
    expect(existsSync(join(root, "dependent.ran"))).toBe(false);
    expect(existsSync(join(root, "independent.ran"))).toBe(true);
    expect(logs.join("\n")).toContain("[check] first: exit 1");
    expect(logs.join("\n")).toContain("[check] independent: exit 0");
    expect(errors.join("\n")).toContain("[check] dependent: blocked by first");
    expect(errors.join("\n")).toContain("[check] failed or blocked: first, dependent");
  } finally {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
});
