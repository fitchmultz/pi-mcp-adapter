import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { IncomingHttpHeaders } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, type StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type * as ClientModule from "@modelcontextprotocol/client";
import { McpServerManager } from "../server-manager.ts";
import {
  MachineHttpServer,
  machineJson,
  machineMessageSchema,
  machineResult,
  readMachineBody,
} from "./fixtures/oauth-machine-wire.ts";
import { requireValue } from "./fixtures/extension-lifecycle.ts";

const captures = vi.hoisted(() => {
  const clients: Client[] = [];
  const transports: {
    url: URL;
    options: ConstructorParameters<typeof StreamableHTTPClientTransport>[1];
    transport: StreamableHTTPClientTransport;
  }[] = [];
  return { clients, transports };
});

vi.mock("@modelcontextprotocol/client", async (importOriginal) => {
  const sdk = await importOriginal<typeof ClientModule>();
  class CapturedClient extends sdk.Client {
    constructor(
      info: ConstructorParameters<typeof sdk.Client>[0],
      options?: ConstructorParameters<typeof sdk.Client>[1],
    ) {
      super(info, options);
      captures.clients.push(this);
    }
  }
  class CapturedTransport extends sdk.StreamableHTTPClientTransport {
    constructor(
      url: URL,
      options?: ConstructorParameters<typeof sdk.StreamableHTTPClientTransport>[1],
    ) {
      super(url, options);
      captures.transports.push({ url, options, transport: this });
    }
  }
  return { ...sdk, Client: CapturedClient, StreamableHTTPClientTransport: CapturedTransport };
});

describe("McpServerManager HTTP bearer auth", () => {
  let manager: McpServerManager;
  let http: MachineHttpServer;
  let url: string;
  let root: string;
  let status = 200;
  const requests: { path: string | undefined; headers: IncomingHttpHeaders; method: string }[] = [];

  beforeEach(async () => {
    captures.clients.length = 0;
    captures.transports.length = 0;
    requests.length = 0;
    root = mkdtempSync(join(tmpdir(), "mcp-commands-"));
    status = 200;
    manager = new McpServerManager();
    http = new MachineHttpServer(async (req, res) => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const body = machineMessageSchema.parse(JSON.parse(await readMachineBody(req)));
      requests.push({ path: req.url, headers: req.headers, method: body.method });
      if (status !== 200) {
        res.writeHead(status).end(`Rejected ${status}`);
        return;
      }
      assert("id" in body);
      machineJson(res, {
        jsonrpc: "2.0",
        id: body.id,
        result: machineResult(body.method, "bearer-auth", "authorized"),
      });
    });
    url = `${await http.listen()}/mcp`;
    vi.stubEnv("MCP_TEST_URL", url);
  });

  afterEach(async () => {
    await manager.closeAll();
    await http.close();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function transport() {
    return requireValue(captures.transports.at(-1));
  }

  function headers(): IncomingHttpHeaders {
    return requireValue(requests.find((request) => request.method === "server/discover")).headers;
  }

  function commandDefinition() {
    const counter = join(root, "counter");
    const command = `!node -e "require('node:fs').appendFileSync(process.argv[1], 'x'); console.log('  resolved  ')" "${counter}"`;
    return {
      count: () => readFileSync(counter, "utf8").length,
      definition: {
        url,
        auth: "bearer" as const,
        bearerToken: command,
        headers: { "X-Token": command, "X-Other": command },
      },
    };
  }

  it("shares successful commands across headers, bearer and connections until reconnect or environment change", async () => {
    const { count, definition } = commandDefinition();
    await manager.connect("remote", definition);
    expect(headers()).toMatchObject({
      authorization: "Bearer resolved",
      "x-token": "resolved",
      "x-other": "resolved",
    });
    await manager.close("remote");
    const next = await manager.connect("remote", definition);
    expect(count()).toBe(1);
    await manager.reconnect("remote", definition, next);
    expect(count()).toBe(2);
    await manager.close("remote");
    vi.stubEnv("MCP_COMMAND_TEST", "changed");
    await manager.connect("remote", definition);
    expect(count()).toBe(3);
  });

  it.each([401, 403])("drops credentials rejected by HTTP %i", async (code) => {
    const { count, definition } = commandDefinition();
    const connection = await manager.connect("remote", definition);
    status = code;
    await expect(connection.client.callTool({ name: "echo", arguments: {} })).rejects.toThrow(
      `Rejected ${code}`,
    );
    status = 200;
    await manager.close("remote");
    await manager.connect("remote", definition);
    expect(count()).toBe(2);
  });

  it.each([
    ["process.exit(1)", "command exited"],
    ["console.log(' ')", "empty output"],
    ["console.log('private\\nvalue')", "invalid header"],
  ])("does not retain unsuccessful command output: %s", async (fail, message) => {
    const marker = join(root, "attempt");
    const command = `!node -e "const fs=require('node:fs');if(!fs.existsSync(process.argv[1])){fs.writeFileSync(process.argv[1], 'x');${fail}}else{console.log('fresh')}" "${marker}"`;
    const definition = { url, headers: { "X-Test": command } };
    await expect(manager.connect("remote", definition)).rejects.toThrow(message);
    await manager.connect("remote", definition);
    expect(headers()["x-test"]).toBe("fresh");
  });

  it("invalidates a running command before a replacement can read its output", async () => {
    const marker = join(root, "started");
    const command = `!node -e "const fs=require('node:fs');if(!fs.existsSync(process.argv[1])){fs.writeFileSync(process.argv[1], 'x');setTimeout(()=>console.log('old'), 1000)}else{console.log('fresh')}" "${marker}"`;
    const definition = { url, headers: { "X-Test": command } };
    const pending = manager.connect("remote", definition).catch((error: unknown) => error);
    await expect.poll(() => existsSync(marker)).toBe(true);
    await manager.close("remote", "reconnect");
    expect(await pending).toBeInstanceOf(Error);
    await manager.connect("remote", definition);
    expect(headers()["x-test"]).toBe("fresh");
  });

  it("rereads a rejected stdio credential on ordinary retry and reuses it after success", async () => {
    const token = join(root, "token");
    const reads = join(root, "reads");
    const definition = {
      command: process.execPath,
      args: [
        "--input-type=module",
        "-e",
        `if (process.env.MCP_TEST_TOKEN !== "fresh") {
          console.error("credential rejected at startup");
          process.exit(1);
        }
        await import(process.argv[1]);`,
        pathToFileURL(resolve("__tests__/fixtures/tools-only-server.mjs")).href,
      ],
      env: {
        MCP_TEST_TOKEN: `!node -e "const fs=require('node:fs');fs.appendFileSync(process.argv[2],'x');process.stdout.write(fs.readFileSync(process.argv[1]))" "${token}" "${reads}"`,
      },
    };
    writeFileSync(token, "expired");
    await expect(manager.connect("local", definition)).rejects.toThrow(
      "credential rejected at startup",
    );
    expect(readFileSync(reads, "utf8")).toBe("x");

    writeFileSync(token, "fresh");
    const retried = await manager.connect("local", definition);
    expect(retried.tools.map((tool) => tool.name)).toEqual(["noop"]);
    expect(readFileSync(reads, "utf8")).toBe("xx");
    await manager.close("local");
    const reopened = await manager.connect("local", definition);
    expect(reopened.tools.map((tool) => tool.name)).toEqual(["noop"]);
    expect(readFileSync(reads, "utf8")).toBe("xx");
  });

  it("isolates stdio command results by owner and server definition", async () => {
    const { definition, count } = commandDefinition();
    const events = join(root, "events");
    const stdio = {
      command: process.execPath,
      args: [resolve("__tests__/fixtures/lazy-startup-mcp-server.mjs")],
      env: { MCP_STARTUP_FIXTURE_EVENTS: events, MCP_STARTUP_FIXTURE_NAME: definition.bearerToken },
    };
    const owner = new AbortController();
    manager.setRuntimeSignal(owner.signal);
    for (const name of ["one", "one", "two"]) {
      await manager.connect(name, stdio);
      await manager.close(name);
    }
    expect(count()).toBe(2);
    expect(readFileSync(events, "utf8").trim().split("\n")).toEqual(
      Array.from({ length: 3 }, () => JSON.stringify({ event: "spawn", server: "resolved" })),
    );
    await manager.connect("one", { ...stdio, env: { ...stdio.env, CONTEXT: "changed" } });
    await manager.close("one");
    expect(count()).toBe(3);
    owner.abort();
    manager.setRuntimeSignal(new AbortController().signal);
    await manager.connect("two", stdio);
    expect(count()).toBe(4);
  });

  it("interpolates ${VAR} URL placeholders", async () => {
    vi.stubEnv("MCP_TEST_URL", url);
    await manager.connect("remote", { url: "${MCP_TEST_URL}" });

    expect(transport().url.href).toBe(url);
    expect(requests.map((request) => request.path)).toEqual(["/mcp", "/mcp"]);
  });

  it("interpolates $env:VAR URL placeholders", async () => {
    vi.stubEnv("MCP_TEST_URL", url);
    await manager.connect("remote", { url: "$env:MCP_TEST_URL" });

    expect(transport().url.href).toBe(url);
    expect(requests.map((request) => request.path)).toEqual(["/mcp", "/mcp"]);
  });

  it("interpolates {env:VAR} URL and header placeholders", async () => {
    vi.stubEnv("MCP_TEST_URL", url);
    vi.stubEnv("MCP_TEST_BEARER_TOKEN", "brace-token");
    await manager.connect("remote", {
      url: "{env:MCP_TEST_URL}",
      headers: { Authorization: "Bearer {env:MCP_TEST_BEARER_TOKEN}" },
    });

    expect(transport().url.href).toBe(url);
    expect(headers().authorization).toBe("Bearer brace-token");
  });

  it("fails closed when URL placeholders are missing", async () => {
    delete process.env["MCP_TEST_URL"];
    await expect(manager.connect("remote", { url: "https://${MCP_TEST_URL}/mcp" })).rejects.toThrow(
      "Missing environment variable in MCP server URL: MCP_TEST_URL",
    );
    await expect(
      manager.connect("brace-remote", { url: "https://{env:MCP_TEST_URL}/mcp" }),
    ).rejects.toThrow("Missing environment variable in MCP server URL: MCP_TEST_URL");
    expect(captures.transports).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("interpolates ${VAR} bearerToken placeholders", async () => {
    vi.stubEnv("MCP_TEST_BEARER_TOKEN", "placeholder-token");
    await manager.connect("remote", {
      url,
      auth: "bearer",
      bearerToken: "${MCP_TEST_BEARER_TOKEN}",
    });
    expect(headers().authorization).toBe("Bearer placeholder-token");
  });

  it("interpolates $env:VAR bearerToken placeholders", async () => {
    vi.stubEnv("MCP_TEST_BEARER_TOKEN", "env-prefix-token");
    await manager.connect("remote", {
      url,
      auth: "bearer",
      bearerToken: "$env:MCP_TEST_BEARER_TOKEN",
    });
    expect(headers().authorization).toBe("Bearer env-prefix-token");
  });

  it("keeps bearerTokenEnv support", async () => {
    vi.stubEnv("MCP_TEST_BEARER_TOKEN_ENV", "named-env-token");
    await manager.connect("remote", {
      url,
      auth: "bearer",
      bearerTokenEnv: "MCP_TEST_BEARER_TOKEN_ENV",
    });
    expect(headers().authorization).toBe("Bearer named-env-token");
  });

  it("replaces case-variant Authorization headers with the explicit bearer token", async () => {
    await manager.connect("remote", {
      url,
      auth: "bearer",
      bearerToken: "new-token",
      headers: { authorization: "Bearer old-token" },
    });

    expect(headers().authorization).toBe("Bearer new-token");
  });

  it("fails before connecting when explicit bearer environment variables are missing", async () => {
    delete process.env["MCP_TEST_MISSING_BEARER"];
    await expect(
      manager.connect("token", {
        url,
        auth: "bearer",
        bearerToken: "${MCP_TEST_MISSING_BEARER}",
      }),
    ).rejects.toThrow(
      "Missing environment variable in MCP server bearerToken: MCP_TEST_MISSING_BEARER",
    );
    await expect(
      manager.connect("env", {
        url,
        auth: "bearer",
        bearerTokenEnv: "MCP_TEST_MISSING_BEARER",
      }),
    ).rejects.toThrow(
      "Missing environment variable in MCP server bearerTokenEnv: MCP_TEST_MISSING_BEARER",
    );
    expect(captures.transports).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("treats explicitly empty bearer credentials as unconfigured", async () => {
    vi.stubEnv("MCP_TEST_EMPTY_BEARER", "");
    await manager.connect("empty-token", { url, auth: "bearer", bearerToken: "" });
    expect(headers().authorization).toBeUndefined();
    await manager.close("empty-token");
    await manager.connect("empty-env", {
      url,
      auth: "bearer",
      bearerTokenEnv: "MCP_TEST_EMPTY_BEARER",
    });
    const discovers = requests.filter((request) => request.method === "server/discover");
    expect(discovers.map((request) => request.headers.authorization)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("preserves an explicit Authorization header when bearer env resolution is unset", async () => {
    delete process.env["MCP_TEST_MISSING_BEARER"];
    await manager.connect("remote", {
      url,
      auth: "bearer",
      bearerTokenEnv: "MCP_TEST_MISSING_BEARER",
      headers: { Authorization: "Bearer explicit-token" },
    });

    expect(headers().authorization).toBe("Bearer explicit-token");
  });

  it("does not interpolate a partial bearer token over an explicit Authorization header", async () => {
    delete process.env["MCP_TEST_MISSING_BEARER"];
    await manager.connect("remote-partial", {
      url,
      auth: "bearer",
      bearerToken: "id.${MCP_TEST_MISSING_BEARER}",
      headers: { Authorization: "Bearer explicit-token" },
    });

    expect(headers().authorization).toBe("Bearer explicit-token");
  });

  it("uses configured headers without implicit OAuth", async () => {
    await manager.connect("remote", { url, headers: { "X-Goog-Api-Key": "api-key" } });

    expect(headers()["x-goog-api-key"]).toBe("api-key");
    expect(transport().options?.authProvider).toBeUndefined();
  });

  it("preserves OAuth redirect URI and client metadata for HTTP transports", async () => {
    await manager.connect("remote", {
      url,
      auth: "oauth",
      oauth: {
        redirectUri: "http://127.0.0.1:3118/callback",
        clientName: "Custom MCP",
        clientUri: "https://example.com/custom-mcp",
      },
    });

    const authProvider = transport().options?.authProvider;
    assert(authProvider !== undefined && "clientMetadata" in authProvider);
    expect(authProvider.redirectUrl).toBe("http://127.0.0.1:3118/callback");
    expect(authProvider.clientMetadata.redirect_uris).toEqual(["http://127.0.0.1:3118/callback"]);
    expect(authProvider.clientMetadata.client_name).toBe("Custom MCP");
    expect(authProvider.clientMetadata.client_uri).toBe("https://example.com/custom-mcp");
    expect(headers().authorization).toBeUndefined();
    expect(requests.map((request) => request.method)).toEqual(["server/discover", "tools/list"]);
  });

  it("connects the actual HTTP client once with the configured timeout", async () => {
    const connect = vi.spyOn(Client.prototype, "connect");
    manager.setDefaultRequestTimeoutMs(2500);
    await manager.connect("remote", { url, requestTimeoutMs: 5000 });

    expect(connect).toHaveBeenCalledTimes(1);
    expect(captures.clients).toHaveLength(1);
    expect(captures.transports).toHaveLength(1);
    expect(connect).toHaveBeenCalledWith(transport().transport, { timeout: 5000 });
    expect(connect.mock.contexts[0]).toBe(captures.clients[0]);
    expect(requests.map((request) => request.method)).toEqual(["server/discover", "tools/list"]);
  });
});
