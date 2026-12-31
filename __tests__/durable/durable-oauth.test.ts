import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { makeTempDir } from "../fixtures/temp-dir.ts";
import { getMetadataCachePath } from "../../agent-dir.ts";
import type { ServerEntry } from "../../config-types.ts";
import type { DurableOAuthReturnResult } from "../../durable.ts";
import { asObjectRecord } from "../../mcp-output-values.ts";
import { computeServerHash } from "../../metadata-cache.ts";
import { OAuthRecoveryHttp } from "../fixtures/oauth-recovery-http.ts";
import {
  findTool,
  isolateHome,
  makeToolApi,
  resetDurableTestGlobals,
  startHttpMcpServer,
  textOf,
  trackAdapter,
} from "./durable-adapter-harness.ts";

afterEach(resetDurableTestGlobals);

const env = { id: "ssh:machine", cwd: "/workspace" };

describe("Durable OAuth", () => {
  it.each(["base", "scoped"])(
    "reconnects when only the %s native OAuth callback changes",
    async (scope) => {
      await isolateHome();
      const initialize = vi.fn<() => Promise<void>>(async () => {});
      const { url } = await startHttpMcpServer({
        serverLabel: "callback",
        onInitialize: initialize,
      });
      const cwd = await makeTempDir("durable-oauth-");
      const project = scope === "base" ? cwd : await makeTempDir("durable-oauth-scoped-");
      await mkdir(join(project, ".pi"), { recursive: true });
      const writeConfig = (path: string) =>
        writeFile(
          join(project, ".pi", "mcp.json"),
          JSON.stringify({
            mcpServers: { work: { url, oauth: { callbackUrl: "http://127.0.0.1/" + path } } },
          }),
        );
      await writeConfig("old");
      const adapter = trackAdapter({ cwd, projectTrusted: true, includeNativePi: true });
      const api = makeToolApi({ id: "local", cwd: project });
      const call = () =>
        findTool(adapter.extension, "mcp").execute(
          { action: "call", server: "work", tool: "whoami", args: {} },
          api,
          {},
        );

      await adapter.start();
      expect((await call()).structuredOutput).toMatchObject({ label: "callback" });
      expect(initialize).toHaveBeenCalledOnce();
      await writeConfig("new");
      await adapter.reconcile({ cwd: project });
      expect((await call()).structuredOutput).toMatchObject({ label: "callback" });
      expect(initialize).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps a browser callback alive while an unrelated server changes", async () => {
    vi.stubEnv("PI_CODING_AGENT_DIR", await makeTempDir("durable-browser-"));
    const wire = new OAuthRecoveryHttp("legacy");
    await wire.listen();
    onTestFinished(() => wire.close());
    const waiting = Promise.withResolvers<undefined>();
    const callback = Promise.withResolvers<DurableOAuthReturnResult>();
    const other = { url: `${wire.origin}/other` };
    const adapter = trackAdapter({
      env,
      config: { mcpServers: { auth: { url: `${wire.origin}/mcp` }, other } },
      resolveTransportHooks: () => ({ fetch }),
      oauthCallbackHandler: {
        register: async () => ({
          redirectUrl: `${wire.origin}/callback`,
          waitForCallback: () => {
            waiting.resolve(undefined);
            return callback.promise;
          },
          dispose: vi.fn<() => void>(),
        }),
      },
    });
    const run = (action: string) =>
      findTool(adapter.extension, "mcp").execute(
        { action, server: "auth", args: { waitForCallback: true } },
        makeToolApi(env),
        {},
      );
    const start = await run("auth-start");
    expect(start.isError, textOf(start)).not.toBe(true);
    const completion = Promise.allSettled([run("auth-complete")]);
    await waiting.promise;
    other.url = `${wire.origin}/new`;
    await adapter.reconcile();
    const browser = await fetch(String(asObjectRecord(start.details)?.["authorizationUrl"]), {
      redirect: "manual",
    });
    callback.resolve(
      Object.fromEntries(new URL(browser.headers.get("location") ?? "").searchParams),
    );
    expect(await completion).toMatchObject([
      { status: "fulfilled", value: { details: { status: "authenticated" } } },
    ]);
    expect(wire.exchanges).toHaveLength(1);
  });

  it.each(["complete", "remove", "replace"])(
    "keeps OAuth scoped after status: %s",
    async (mode) => {
      vi.stubEnv("PI_CODING_AGENT_DIR", await makeTempDir("durable-oauth-"));
      const wire = new OAuthRecoveryHttp("legacy");
      await wire.listen();
      try {
        const routes: string[] = [];
        const config: { mcpServers: Record<string, { url: string }> } = {
          mcpServers: { auth: { url: `${wire.origin}/mcp` } },
        };
        const remote = mode === "complete";
        const adapter = trackAdapter({
          config,
          ...(remote
            ? {
                env,
                resolveTransportHooks: ({ env: machine }) => ({
                  fetch: (input, init) => {
                    const path = new URL(input instanceof Request ? input.url : input).pathname;
                    routes.push(machine === env ? path : `fresh:${path}`);
                    return fetch(input, init);
                  },
                }),
              }
            : {}),
        });
        const run = (action: string, redirectUrl?: string, machine = env) =>
          findTool(adapter.extension, "mcp").execute(
            { action, server: "auth", redirectUrl },
            makeToolApi(remote ? machine : undefined),
            {},
          );
        const started = await run("auth-start");
        expect(started.isError, textOf(started)).not.toBe(true);
        const browser = await fetch(String(asObjectRecord(started.details)?.["authorizationUrl"]), {
          redirect: "manual",
        });
        const redirect = browser.headers.get("location") ?? "";
        expect(redirect).not.toBe("");
        await run("status");
        if (remote) {
          await adapter.reconcile();
          config.mcpServers["other"] = { url: `${wire.origin}/other` };
        } else {
          config.mcpServers = mode === "remove" ? {} : { auth: { url: `${wire.origin}/new` } };
        }
        await adapter.reconcile();
        const result = await run("auth-complete", redirect, { ...env });
        expect(result.isError ?? false, textOf(result)).toBe(!remote);
        expect(wire.exchanges).toHaveLength(remote ? 1 : 0);
        expect(routes.includes("/register")).toBe(remote);
        expect(routes.includes("fresh:/token")).toBe(remote);
        expect(routes.some((path) => path.startsWith("/.well-known/"))).toBe(remote);
      } finally {
        await wire.close();
      }
    },
  );

  it.each(["https://${DURABLE_MISSING}/mcp", "bad url"])(
    "reports status and OAuth startup failure for %s",
    async (url) => {
      vi.stubEnv("DURABLE_MISSING", undefined);
      const adapter = trackAdapter({ config: { mcpServers: { bad: { url, auth: "oauth" } } } });
      expect(adapter.serverInfo("bad")).toEqual({ name: "bad", supportsAuth: false });
      const result = await findTool(adapter.extension, "mcp").execute(
        { action: "auth-start", server: "bad" },
        makeToolApi(),
        {},
      );
      expect(result).toMatchObject({ isError: true, details: { error: "auth_start_failed" } });
    },
  );

  it("suppresses mcp auth-start guidance when disableProxyTool is true", async () => {
    const oauthServer = new OAuthRecoveryHttp("modern");
    oauthServer.controls.protectedMethod = "server/discover";
    await oauthServer.listen();
    try {
      const cacheDir = await makeTempDir("durable-cache-");
      vi.stubEnv("PI_CODING_AGENT_DIR", cacheDir);
      const definition: ServerEntry = {
        url: `${oauthServer.origin}/mcp`,
        auth: "oauth",
        lifecycle: "lazy",
        directTools: true,
      };
      await mkdir(join(cacheDir, "fitch-mcp-adapter"), { recursive: true });
      await writeFile(
        getMetadataCachePath(cacheDir),
        JSON.stringify({
          version: 2,
          servers: {
            authsrv: {
              configHash: computeServerHash(definition),
              tools: [{ name: "whoami", inputSchema: { type: "object" } }],
              resources: [],
              prompts: [],
              cachedAt: Date.now(),
            },
          },
        }),
        "utf8",
      );

      const withoutProxy = trackAdapter({
        metadataCache: true,
        config: {
          settings: { disableProxyTool: true },
          mcpServers: { authsrv: definition },
        },
      });
      const toolNoProxy = findTool(withoutProxy.extension, "mcp__authsrv__whoami");
      const resNoProxy = await toolNoProxy.execute({}, makeToolApi(), BACKGROUND_CONTEXT);
      expect(resNoProxy.isError).toBe(true);
      expect(asObjectRecord(resNoProxy.details)?.["error"]).toBe("auth_required");
      const textNoProxy = resNoProxy.output?.[0]?.type === "text" ? resNoProxy.output[0].text : "";
      expect(textNoProxy).toContain("requires OAuth authentication");
      expect(textNoProxy).not.toContain('mcp({ action: "auth-start"');

      const withProxy = trackAdapter({
        metadataCache: true,
        config: {
          settings: { disableProxyTool: false },
          mcpServers: { authsrv: definition },
        },
      });
      const toolWithProxy = findTool(withProxy.extension, "mcp__authsrv__whoami");
      const resWithProxy = await toolWithProxy.execute({}, makeToolApi(), BACKGROUND_CONTEXT);
      expect(resWithProxy.isError).toBe(true);
      const textWithProxy =
        resWithProxy.output?.[0]?.type === "text" ? resWithProxy.output[0].text : "";
      expect(textWithProxy).toContain('mcp({ action: "auth-start"');
    } finally {
      await oauthServer.close();
    }
  });
});
