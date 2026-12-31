import { expect, it } from "vitest";
import { ConsentManager, resolveUiToolConsent } from "../consent-manager.ts";
import type { McpConfig, McpUiToolConsent } from "../config-types.ts";

it("requires a decision per server and prompts again after a denial", () => {
  const consent = new ConsentManager();
  expect(consent.requiresPrompt("reports")).toBe(true);
  expect(() => consent.ensureApproved("reports")).toThrow(
    'Tool call approval required for "reports"',
  );

  consent.registerDecision("reports", false);
  expect(consent.requiresDecision("reports")).toBe(true);
  expect(() => consent.ensureApproved("reports")).toThrow(
    'Tool calls for "reports" were denied for this session',
  );

  consent.registerDecision("reports", true);
  expect(consent.requiresPrompt("reports")).toBe(false);
  expect(consent.requiresDecision("reports")).toBe(false);
  expect(() => consent.ensureApproved("reports")).not.toThrow();
  expect(consent.requiresPrompt("tickets")).toBe(true);
  expect(() => consent.ensureApproved("tickets")).toThrow(/approval required/);

  consent.registerDecision("reports", false);
  expect(() => consent.ensureApproved("reports")).toThrow(/denied for this session/);
});

it("allows calls without prompting under the always policy despite a prior denial", () => {
  const consent = new ConsentManager();
  consent.registerDecision("reports", false);
  expect(consent.requiresPrompt("reports", "always")).toBe(false);
  expect(consent.requiresDecision("reports", "always")).toBe(false);
  expect(() => consent.ensureApproved("reports", "always")).not.toThrow();
});

it("denies calls without prompting under the never policy despite prior approval", () => {
  const consent = new ConsentManager();
  consent.registerDecision("reports", true);
  expect(consent.requiresPrompt("reports", "never")).toBe(false);
  expect(consent.requiresDecision("reports", "never")).toBe(false);
  expect(() => consent.ensureApproved("reports", "never")).toThrow(
    'Tool calls from UI are denied by configuration for "reports"',
  );
});

it.each<{ config: McpConfig | undefined; expected: McpUiToolConsent }>([
  { config: undefined, expected: "once-per-server" },
  {
    config: { mcpServers: { reports: {} }, settings: { uiToolConsent: "always" } },
    expected: "always",
  },
  {
    config: {
      mcpServers: { reports: { uiToolConsent: "never" } },
      settings: { uiToolConsent: "always" },
    },
    expected: "never",
  },
])(
  "resolves UI consent to $expected from server policy, global policy, or default",
  ({ config, expected }) => {
    expect(resolveUiToolConsent(config, "reports")).toBe(expected);
  },
);
