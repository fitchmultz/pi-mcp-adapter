import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  formatOAuthCredentialStoreUnavailable,
  OAuthCredentialStoreError,
} from "../../mcp-auth.ts";

describe("keyring native binding fallback", () => {
  it("preserves loader failures and tries the Linux musl binding after gnu", async () => {
    const authUrl = new URL("../../mcp-auth.ts", import.meta.url).href;
    const fixtureUrl = new URL("../fixtures/keyring-read-only.cts", import.meta.url).href;
    const script = `
      import assert from "node:assert/strict";
      import { registerHooks } from "node:module";
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
      const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch");
      assert(platformDescriptor !== undefined && archDescriptor !== undefined);
      const loaderError = new Error("package loader failed");
      const resolved = [];
      let linuxFallback = false;
      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === "@napi-rs/keyring") {
            throw loaderError;
          }
          if (linuxFallback && specifier.startsWith("@napi-rs/keyring-linux-x64-")) {
            resolved.push(specifier);
            if (specifier.includes("-gnu/")) {
              throw new Error("gnu binding unavailable");
            }
            return { url: "file:///tmp/keyring-linux-x64-musl/package.json", shortCircuit: true };
          }
          if (specifier.endsWith(".node")) {
            if (linuxFallback && specifier.endsWith("keyring.linux-x64-musl.node")) {
              return { url: ${JSON.stringify(fixtureUrl)}, shortCircuit: true };
            }
            throw new Error("native binding failed");
          }
          return nextResolve(specifier, context);
        },
      });
      try {
        const { getAuthEntry } = await import(${JSON.stringify(authUrl)});
        await assert.rejects(
          async () => getAuthEntry({ serverName: "fallback-failure", serverUrl: "https://api.example.com" }),
          (error) => {
            assert(error instanceof Error);
            assert.match(error.message, /Failed to read OAuth credentials/);
            let current = error;
            while (typeof current === "object" && current !== null) {
              if (current === loaderError) return true;
              current = "cause" in current ? current.cause : undefined;
            }
            assert.fail("original loader error was not preserved in the cause chain");
          },
        );
        Object.defineProperty(process, "platform", { ...platformDescriptor, value: "linux" });
        Object.defineProperty(process, "arch", { ...archDescriptor, value: "x64" });
        linuxFallback = true;
        let eventLoopTicks = 0;
        let settled = false;
        const tick = setInterval(() => { if (!settled) eventLoopTicks += 1; }, 2);
        try {
          const entry = await getAuthEntry({ serverName: "fallback-success", serverUrl: "https://api.example.com" });
          settled = true;
          assert.strictEqual(entry, undefined);
        } finally {
          clearInterval(tick);
        }
        assert.ok(eventLoopTicks > 0, "expected event loop progress during AsyncEntry read");
        assert.deepStrictEqual(resolved, [
          "@napi-rs/keyring-linux-x64-gnu/package.json",
          "@napi-rs/keyring-linux-x64-musl/package.json",
        ]);
      } finally {
        hooks.deregister();
      }
    `;
    const env = { ...process.env };
    delete env["PI_MCP_ADAPTER_TEST_AUTH_STORE"];
    delete env["PREFIX"];
    const result = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)), env, timeout: 10_000 },
    );
    expect(result.stderr).toBe("");
  });

  it("resolves Linux arm and riscv64 native bindings in the fallback table", async () => {
    const authUrl = new URL("../../mcp-auth.ts", import.meta.url).href;
    const fixtureUrl = new URL("../fixtures/keyring-read-only.cts", import.meta.url).href;
    for (const [arch, suffix] of [
      ["arm", "linux-arm-gnueabihf"],
      ["riscv64", "linux-riscv64-gnu"],
    ] as const) {
      const script = `
        import assert from "node:assert/strict";
        import { registerHooks } from "node:module";
        const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
        const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch");
        assert(platformDescriptor !== undefined && archDescriptor !== undefined);
        Object.defineProperty(process, "platform", { ...platformDescriptor, value: "linux" });
        Object.defineProperty(process, "arch", { ...archDescriptor, value: ${JSON.stringify(arch)} });
        const resolved = [];
        const hooks = registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier === "@napi-rs/keyring") {
              throw new Error("package loader failed");
            }
            if (specifier === "@napi-rs/keyring-${suffix}/package.json") {
              resolved.push(specifier);
              return { url: "file:///tmp/keyring-${suffix}/package.json", shortCircuit: true };
            }
            if (specifier.endsWith("keyring.${suffix}.node")) {
              return { url: ${JSON.stringify(fixtureUrl)}, shortCircuit: true };
            }
            return nextResolve(specifier, context);
          },
        });
        try {
          const { getAuthEntry } = await import(${JSON.stringify(authUrl)});
          const entry = await getAuthEntry({
            serverName: "fallback-${arch}",
            serverUrl: "https://api.example.com",
          });
          assert.strictEqual(entry, undefined);
          assert.deepStrictEqual(resolved, ["@napi-rs/keyring-${suffix}/package.json"]);
        } finally {
          hooks.deregister();
        }
      `;
      const env = { ...process.env };
      delete env["PI_MCP_ADAPTER_TEST_AUTH_STORE"];
      delete env["PREFIX"];
      const result = await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "-e", script],
        { cwd: fileURLToPath(new URL("../..", import.meta.url)), env, timeout: 10_000 },
      );
      expect(result.stderr).toBe("");
    }
  });
});

describe("native credential-store guidance", () => {
  it.each([
    ["native error name", new Error("errSecInteractionNotAllowed")],
    ["native error message", new Error("User interaction is not allowed.")],
    ["OSStatus in the message", new Error("Security framework error: -25308")],
    ["numeric error code", Object.assign(new Error("Keychain access failed"), { code: -25308 })],
  ])("recognizes macOS Keychain interaction denial from the %s", (_label, nativeError) => {
    const bindingError = new Error("Couldn't access platform storage", { cause: nativeError });
    const error = new OAuthCredentialStoreError("write failed", "write", bindingError);
    const guidance =
      process.platform === "darwin"
        ? /macOS Keychain.*same session.*security unlock-keychain/
        : undefined;

    expect(error.message).toMatch(guidance ?? /^write failed$/);
    expect(formatOAuthCredentialStoreUnavailable(error)).toMatch(
      guidance ??
        /^OAuth credential store unavailable\. Configure or unlock the OS credential store and retry\.$/,
    );
  });

  it("recognizes a revoked Linux keyring through the error cause chain", () => {
    const nativeError = new Error("Couldn't access platform storage: KeyRevoked", {
      cause: new Error("KeyRevoked"),
    });
    const error = new OAuthCredentialStoreError("read failed", "read", nativeError);

    const message = formatOAuthCredentialStoreUnavailable(error);
    const expected =
      process.platform === "linux"
        ? ["Linux session keyring may be revoked", "fresh login/keyring session"]
        : ["OAuth credential store unavailable"];
    for (const text of expected) {
      expect(message).toContain(text);
    }
  });
});
