import { afterEach, describe, expect, it, vi } from "vitest";
import { extractOAuthConfig } from "../mcp-auth-flow.ts";
import {
  getMissingEnvVars,
  interpolateEnvRecord,
  interpolateEnvVars,
  resolveBearerToken,
  resolveConfigPath,
  resolveServerUrl,
} from "../utils.ts";

describe("OpenCode environment interpolation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("supports {env:VAR} in env, headers, cwd, and OAuth fields", () => {
    vi.stubEnv("MCP_TEST_VALUE", "interpolated");

    expect(interpolateEnvVars("prefix-{env:MCP_TEST_VALUE}")).toBe("prefix-interpolated");
    expect(interpolateEnvRecord({ Authorization: "Bearer {env:MCP_TEST_VALUE}" })).toEqual({
      Authorization: "Bearer interpolated",
    });
    expect(resolveConfigPath("{env:MCP_TEST_VALUE}/server")).toBe("interpolated/server");
    expect(
      extractOAuthConfig({
        url: "https://example.test/mcp",
        oauth: {
          clientId: "{env:MCP_TEST_VALUE}-client",
          clientSecret: "{env:MCP_TEST_VALUE}-secret",
          scope: "scope-{env:MCP_TEST_VALUE}",
        },
      }),
    ).toEqual({
      clientId: "interpolated-client",
      clientSecret: "interpolated-secret",
      scope: "scope-interpolated",
    });
  });

  it("fails closed before URL resolution when a brace variable is missing", () => {
    vi.stubEnv("MCP_TEST_URL", undefined);
    expect(() => resolveServerUrl({ url: "https://{env:MCP_TEST_URL}/mcp" })).toThrow(
      "Missing environment variable in MCP server URL: MCP_TEST_URL",
    );
  });

  it("interpolates env variables in a single pass so substituted values are never re-expanded", () => {
    vi.stubEnv("MCP_TEST_SECRET", "leaked-secret");
    vi.stubEnv("MCP_TEST_VALUE", "$env:MCP_TEST_SECRET|{env:MCP_TEST_SECRET}|${MCP_TEST_SECRET}");

    expect(interpolateEnvVars("${MCP_TEST_VALUE}")).toBe(
      "$env:MCP_TEST_SECRET|{env:MCP_TEST_SECRET}|${MCP_TEST_SECRET}",
    );
    expect(interpolateEnvVars("$env:MCP_TEST_VALUE")).toBe(
      "$env:MCP_TEST_SECRET|{env:MCP_TEST_SECRET}|${MCP_TEST_SECRET}",
    );
    expect(interpolateEnvVars("{env:MCP_TEST_VALUE}")).toBe(
      "$env:MCP_TEST_SECRET|{env:MCP_TEST_SECRET}|${MCP_TEST_SECRET}",
    );
    expect(
      interpolateEnvVars("${MCP_TEST_SECRET}:$env:MCP_TEST_SECRET:{env:MCP_TEST_SECRET}"),
    ).toBe("leaked-secret:leaked-secret:leaked-secret");
    vi.stubEnv("MCP_TEST_URL", undefined);
    expect(getMissingEnvVars("${MCP_TEST_URL}-$env:MCP_TEST_URL-{env:MCP_TEST_URL}")).toEqual([
      "MCP_TEST_URL",
    ]);
  });

  it("keeps command-shaped values literal when reading bearer-token env vars or cache inputs", () => {
    vi.stubEnv("MCP_TEST_BEARER_TOKEN_ENV", "!literal-token");
    const expression = "!read-secret";
    expect(interpolateEnvRecord({ Secret: expression })).toEqual({ Secret: expression });
    expect(resolveBearerToken({ bearerTokenEnv: "MCP_TEST_BEARER_TOKEN_ENV" })).toBe(
      "!literal-token",
    );
  });
});
