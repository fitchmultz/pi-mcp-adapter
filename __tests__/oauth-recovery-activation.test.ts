import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InsufficientScopeError } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { executeAuthComplete } from "../proxy-modes.ts";
import type { ServerEntry } from "../types.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";
import { content, scopes } from "./fixtures/oauth-recovery.ts";
import { useRecoveryHarness } from "./oauth-recovery-harness.ts";

const browser = vi.hoisted(() => ({ open: vi.fn<(_url: string) => Promise<void>>() }));
vi.mock("open", () => ({ default: browser.open }));
const harness = useRecoveryHarness(browser.open);

describe("OAuth implicit activation, catalog challenges, and warm policy", () => {
  for (const era of ["legacy", "modern"] as const) {
    it.each(["tools/list", "prompts/list", "resources/list"] as const)(
      `${era} activates implicit OAuth for protected %s`,
      async (method) => {
        const f = await harness.fixture(era);
        f.controls.protectedMethod = method;
        expect((await f.connect()).status).toBe("needs-auth");
        await f.manual();
        await f.manager.close(f.name);
        expect((await f.connect()).status).toBe("connected");
        expect(f.exchanges).toHaveLength(1);
        expect(browser.open).not.toHaveBeenCalled();
      },
    );

    it.each(["handshake", "tools/list", "prompts/list", "resources/list"] as const)(
      `${era} activates a fresh runtime's stored token at %s without consent`,
      async (phase) => {
        const f = await harness.fixture(era);
        await f.seed("basic write");
        const handshake = era === "legacy" ? "initialize" : "server/discover";
        const method = phase === "handshake" ? handshake : phase;
        f.controls.protectedMethod = method;
        expect((await f.connect()).status).toBe("connected");
        expect(f.requests.filter((r) => r.method === method)).toHaveLength(2);
        expect(f.exchanges).toHaveLength(0);
        expect(browser.open).not.toHaveBeenCalled();
        f.controls.protectedMethod = "";
        await f.manager.reconnect(
          f.name,
          f.definition,
          requireValue(f.manager.getConnection(f.name)),
        );
        expect((await f.call()).details["error"]).toBeUndefined();
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(1);
      },
    );

    it.each([401, 403] as const)(
      `${era} first protected tool %s activates once with stored tokens and survives replacement`,
      async (status) => {
        const f = await harness.fixture(era);
        f.controls.challengeStatus = status;
        await f.seed("basic write");
        await f.connect();
        expect((await f.call()).details["error"]).toBeUndefined();
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(2);
        const old = requireValue(f.manager.getConnection(f.name));
        await f.manager.reconnect(f.name, f.definition, old);
        expect((await f.call()).details["error"]).toBeUndefined();
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(3);
        expect(f.authorizations).toHaveLength(0);
        expect(f.exchanges).toHaveLength(0);
      },
    );

    it.each([401, 403] as const)(
      `${era} manual first-tool %s handoff needs no extra sign-in to use the saved token`,
      async (status) => {
        const f = await harness.fixture(era);
        f.controls.challengeStatus = status;
        if (status === 401) {
          f.controls.accessScope = "basic";
        }
        await f.connect();
        expect((await f.call()).details["error"]).toBe("auth_required");
        const { authorizationUrl } = await f.start();
        const callback = await f.authorize(authorizationUrl);
        expect(
          (await executeAuthComplete(f.state, f.name, callback)).details["authenticated"],
        ).toBe(true);
        expect((await f.call()).details["error"]).toBeUndefined();
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(3);
        expect(f.authorizations).toHaveLength(1);
        expect(f.exchanges).toHaveLength(1);
        expect(browser.open).not.toHaveBeenCalled();
        await f.manager.reconnect(
          f.name,
          f.definition,
          requireValue(f.manager.getConnection(f.name)),
        );
        expect((await f.call()).details["error"]).toBeUndefined();
        expect(f.authorizations).toHaveLength(1);
        expect(f.exchanges).toHaveLength(1);
      },
    );

    it(`${era} first protected tool 403 activates then permits only one auth flow`, async () => {
      const f = await harness.fixture(era);
      f.controls.challengeStatus = 403;
      f.signIn();
      f.settings.autoAuth = true;
      f.state.ui = f.ui;
      await f.connect();
      expect((await f.call()).details["error"]).toBeUndefined();
      expect(browser.open).toHaveBeenCalledTimes(1);
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(3);
      expect(f.exchanges).toHaveLength(1);
    });

    it(`${era} first protected tool 401 requires a later invocation for write consent`, async () => {
      const f = await harness.fixture(era);
      f.controls.challengeStatus = 401;
      f.signIn();
      f.settings.autoAuth = true;
      f.state.ui = f.ui;
      await f.connect();
      expect((await f.call()).details["error"]).toBe("auth_required");
      expect(browser.open).toHaveBeenCalledTimes(1);
      expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(3);
      expect(f.exchanges).toHaveLength(1);
      expect(f.request()?.challenge?.requiredScope).toBe("write");
      expect((await f.call()).details["error"]).toBeUndefined();
      expect(browser.open).toHaveBeenCalledTimes(2);
    });

    for (const host of ["proxy", "direct"] as const) {
      it.each([
        [false, false],
        [false, true],
        [true, false],
        [true, true],
      ] as const)(`${era} ${host} warm scope policy autoAuth=%s UI=%s`, async (autoAuth, ui) => {
        const f = await harness.fixture(era);
        f.definition.auth = "oauth";
        await f.seed("basic");
        f.signIn();
        f.settings.autoAuth = autoAuth;
        if (ui) {
          f.state.ui = f.ui;
        }
        await f.connect();
        const result = await f.callHost(host);
        const eligible = autoAuth && ui;
        expect(result).toMatchObject(
          eligible
            ? { ok: true, data: content("write") }
            : { ok: false, error: { code: "auth_required" } },
        );
        expect(browser.open).toHaveBeenCalledTimes(eligible ? 1 : 0);
        expect(f.authorizations).toHaveLength(eligible ? 1 : 0);
        expect(f.exchanges).toHaveLength(eligible ? 1 : 0);
        expect(f.requests.filter((r) => r.method === "tools/call")).toHaveLength(eligible ? 2 : 1);
        expect(f.authorizations.map((url) => scopes(url.searchParams.get("scope")))).toEqual(
          eligible ? [["basic", "write"]] : [],
        );
      });
    }
  }

  it.each([
    ["tools/list", 404, true],
    ["tools/list", 405, true],
    ["prompts/list", 404, false],
    ["prompts/list", 405, false],
    ["resources/list", 404, false],
    ["resources/list", 405, false],
  ] as const)(
    "does not use SSE fallback for %s catalog HTTP %i (mandatory=%s)",
    async (method, status, mandatory) => {
      const f = await harness.fixture("modern");
      f.controls.catalogFailure = { method, status };
      const outcome = f.connect().then(
        (conn) => ({ ok: true, status: conn.status }),
        (error: unknown) => ({ ok: false, error }),
      );
      expect(await outcome).toMatchObject(
        mandatory ? { ok: false, error: { status } } : { ok: true, status: "connected" },
      );
      expect(
        f.http.filter((request) => request.method === "GET" && request.path === "/mcp"),
      ).toHaveLength(0);
      expect(f.requests.filter((request) => request.method === "server/discover")).toHaveLength(1);
      expect(f.request()).toBeUndefined();
    },
  );

  it("does not mask a mandatory catalog failure with an optional catalog auth challenge", async () => {
    const f = await harness.fixture("modern");
    f.controls.catalogFailure = { method: "tools/list", status: 405 };
    f.controls.protectedMethod = "prompts/list";
    await expect(f.connect()).rejects.toMatchObject({ status: 405 });
    expect(f.requests.filter((request) => request.method === "tools/list")).toHaveLength(1);
    expect(f.requests.filter((request) => request.method === "server/discover")).toHaveLength(1);
    expect(browser.open).not.toHaveBeenCalled();
    expect(f.exchanges).toHaveLength(0);
  });

  it.each([
    "tools/call",
    "prompts/get",
    "resources/read",
    "tools/list",
    "prompts/list",
    "resources/list",
  ] as const)(
    "captures native %s before formatting without changing stored tokens",
    async (method) => {
      const f = await harness.fixture("modern");
      f.definition.auth = "oauth";
      await f.seed("basic");
      const dir = await mkdtemp(join(tmpdir(), "oauth-trace-"));
      harness.prependCleanup(() => rm(dir, { recursive: true, force: true }));
      f.manager.setTraceConfig({ enabled: true, file: join(dir, "trace.jsonl") });
      const connection = await f.connect();
      const before = await f.stored();
      f.controls.protectedMethod = method;
      f.controls.protectScope = true;
      const operations: Record<string, () => Promise<unknown>> = {
        "prompts/get": () => f.manager.getPrompt(f.name, "prompt"),
        "resources/read": () => f.manager.readResource(f.name, "test://document"),
        "tools/list": () => connection.client.listTools(undefined, { cacheMode: "refresh" }),
        "prompts/list": () => connection.client.listPrompts(undefined, { cacheMode: "refresh" }),
        "resources/list": () =>
          connection.client.listResources(undefined, { cacheMode: "refresh" }),
        "tools/call": () => connection.client.callTool({ name: "write" }),
      };
      await expect(requireValue(operations[method])()).rejects.toBeInstanceOf(
        InsufficientScopeError,
      );
      expect(f.request()?.challenge?.requiredScope).toBe("write");
      expect(await f.stored()).toEqual(before);
      expect(browser.open).not.toHaveBeenCalled();
      const { authorizationUrl } = await f.start();
      expect(scopes(new URL(authorizationUrl).searchParams.get("scope"))).toEqual([
        "basic",
        "write",
      ]);
    },
  );

  it.each(["tools", "prompts", "resources"] as const)(
    "retains %s list-change challenges from the native refresh",
    async (catalog) => {
      const f = await harness.fixture();
      f.definition.auth = "oauth";
      f.controls.notifications = true;
      await f.seed("basic");
      await f.connect();
      await expect.poll(() => f.controls.stream).toBeDefined();
      f.controls.protectedMethod = `${catalog}/list`;
      f.controls.protectScope = true;
      requireValue(f.controls.stream).write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: `notifications/${catalog}/list_changed` })}\n\n`,
      );
      await expect.poll(() => f.request()?.challenge?.requiredScope).toBe("write");
      expect(f.requests.filter((r) => r.method === `${catalog}/list`)).toHaveLength(2);
      expect(browser.open).not.toHaveBeenCalled();
    },
  );

  it("captures modern pre-Protocol discovery scope and never reads credentials for a public bootstrap", async () => {
    const f = await harness.fixture("modern");
    vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "unavailable");
    try {
      expect((await f.connect()).status).toBe("connected");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(f.request()).toBeUndefined();
    await f.manager.close(f.name);
    f.manager.invalidatePriorDiscovery(f.name);
    f.controls.protectedMethod = "server/discover";
    f.controls.challengeStatus = 403;
    expect((await f.connect()).status).toBe("needs-auth");
    expect(f.request()?.challenge?.requiredScope).toBe("write");
    const { authorizationUrl } = await f.start();
    expect(scopes(new URL(authorizationUrl).searchParams.get("scope"))).toContain("write");
  });

  it.each([
    { auth: false },
    { oauth: false },
    { auth: "bearer", bearerToken: "header-token" },
    { headers: { Authorization: "Bearer header-token" } },
    { disabled: true },
  ] satisfies ServerEntry[])("does not recover OAuth for excluded mode %j", async (options) => {
    const f = await harness.fixture();
    Object.assign(f.definition, options);
    f.controls.challengeStatus = 403;
    f.settings.autoAuth = true;
    f.state.ui = f.ui;
    if (!options.disabled) {
      await f.connect();
    }
    expect((await f.call()).details["error"]).toBe(
      options.disabled ? "server_disabled" : "call_failed",
    );
    expect(f.request()).toBeUndefined();
    expect(browser.open).not.toHaveBeenCalled();
    expect(f.exchanges).toHaveLength(0);
  });

  it("keeps explicit OAuth with custom headers eligible but ordinary forbidden errors terminal", async () => {
    const f = await harness.fixture();
    f.definition.auth = "oauth";
    f.definition.headers = { "X-Test": "yes" };
    await f.seed("basic");
    f.signIn();
    f.settings.autoAuth = true;
    f.state.ui = f.ui;
    await f.connect();
    f.controls.genericForbidden = true;
    expect((await f.call()).details["error"]).toBe("call_failed");
    expect(f.request()).toBeUndefined();
    f.controls.genericForbidden = false;
    expect((await f.call()).details["error"]).toBeUndefined();
    expect(browser.open).toHaveBeenCalledTimes(1);
  });
});
