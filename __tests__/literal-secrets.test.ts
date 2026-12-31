import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloneMcpConfig } from "../config.ts";
import { copyLiteralSecretFields, setLiteralSecretFields } from "../literal-secrets.ts";
import { interpolateEnvRecord, resolveBearerToken } from "../utils.ts";

const placeholder = "${MCP_LITERAL_SECRET}";

function makeEntry() {
  return {
    url: "https://mcp.example.test",
    bearerToken: placeholder,
    headers: { "X-Key": placeholder },
    env: { API_KEY: placeholder },
  };
}

describe("vaulted secrets remain literal", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("preserves literal bytes when a loaded server config is cloned", () => {
    vi.stubEnv("MCP_LITERAL_SECRET", "expanded");
    const source = setLiteralSecretFields(makeEntry(), {
      bearerToken: true,
      headers: ["X-Key"],
      env: ["API_KEY"],
    });
    const entry = cloneMcpConfig({ mcpServers: { demo: source } }).mcpServers["demo"];
    assert(entry);
    expect(resolveBearerToken(entry)).toBe(placeholder);
    expect(interpolateEnvRecord(entry.headers)).toEqual({ "X-Key": placeholder });
    expect(interpolateEnvRecord(entry.env)).toEqual({ API_KEY: placeholder });
  });

  it.each(["replace", "copy"])("stops treating removed fields as literal after %s", (operation) => {
    vi.stubEnv("MCP_LITERAL_SECRET", "expanded");
    const entry = makeEntry();
    setLiteralSecretFields(entry, { bearerToken: true, headers: ["X-Key"], env: ["API_KEY"] });
    const replacement = { env: ["API_KEY"] };
    if (operation === "replace") {
      setLiteralSecretFields(entry, replacement);
    } else {
      copyLiteralSecretFields(entry, setLiteralSecretFields(makeEntry(), replacement));
    }
    expect(resolveBearerToken(entry)).toBe("expanded");
    expect(interpolateEnvRecord(entry.headers)).toEqual({ "X-Key": "expanded" });
    expect(interpolateEnvRecord(entry.env)).toEqual({ API_KEY: placeholder });
  });
});
