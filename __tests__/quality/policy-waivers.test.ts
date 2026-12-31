import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  SUBPROCESS_TEST_TIMEOUT_MS,
  checkPolicy,
  createPolicyRepositorySuite,
  runNode,
  updateJson,
} from "./policy-fixture.ts";

const recordSchema = z.record(z.string(), z.unknown());

function testWaiver(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    rule: "test-rule",
    scope: "tsconfig.json",
    approvedBy: "test",
    approvedAt: "2026-12-30",
    expiresOn: "2099-12-31",
    reason: "test",
    compensatingCheck: "test",
    ...overrides,
  };
}

describe("standards record and waiver policy", () => {
  const withPolicyRepository = createPolicyRepositorySuite();
  it.each([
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
  ])(
    "check-policy rejects %s",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async (_name, mutate, diagnostic) => {
      const result = await withPolicyRepository((root) => {
        mutate(root);
        return checkPolicy(root);
      });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(diagnostic);
    },
  );

  it.each([
    [
      "schema URL missing literal https:// prefix",
      (record: Record<string, unknown>) => ({ ...record, $schema: "https:example.com" }),
      "record.$schema: must be a valid https:// URL.",
    ],
    [
      "expired waiver",
      (record: Record<string, unknown>) => ({
        ...record,
        waivers: [
          testWaiver({
            id: "expired-test-waiver",
            approvedAt: "2020-01-01",
            expiresOn: "2020-01-02",
          }),
        ],
      }),
      "Waiver expired-test-waiver expired on 2020-01-02",
    ],
    [
      "stale waiver whose removalCommand exits 0",
      (record: Record<string, unknown>) => ({
        ...record,
        waivers: [testWaiver({ id: "stale-test-waiver", removalCommand: "exit 0" })],
      }),
      "Waiver stale-test-waiver is stale: removalCommand exited 0.",
    ],
    [
      "broken waiver probe exiting non-0/non-1",
      (record: Record<string, unknown>) => ({
        ...record,
        waivers: [testWaiver({ id: "broken-test-waiver", removalCommand: "exit 2" })],
      }),
      "Waiver broken-test-waiver: broken removalCommand exited 2; expected exit 1 while active.",
    ],
  ])(
    "check-waivers --probe rejects %s",
    { timeout: SUBPROCESS_TEST_TIMEOUT_MS },
    async (_name, update, diagnostic) => {
      const result = await withPolicyRepository((root) => {
        updateJson(root, ".fitchhub/standards-record.json", update);
        return runNode(root, [
          resolve(root, "scripts/check-waivers.mjs"),
          "--root",
          root,
          "--probe",
        ]);
      });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(diagnostic);
    },
  );
});
