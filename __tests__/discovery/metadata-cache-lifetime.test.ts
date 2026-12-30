import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, {
  constants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { z } from "zod";
import { PromptSchema, ResourceSchema, ToolSchema } from "@modelcontextprotocol/core";
import * as cacheFormat from "../../metadata-cache-format.ts";
import { projectMetadataCache } from "../../metadata-cache-format.ts";
import { setGlobalServerDefinition } from "../../config-server-scope.ts";
import { resolveHostConfig } from "../../host-registered-servers.ts";
import { isCwdSensitiveStdioServer } from "../../host-reconcile.ts";
import { hasCwdSafeSshArgs } from "../../stdio-cwd.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import {
  computeServerHash,
  getMetadataCachePath,
  isServerCacheValid,
  isServerCacheUsable,
  loadMetadataCache,
  saveMetadataCache,
  saveMetadataCacheAsync,
} from "../../metadata-cache.ts";
import {
  collectMetadataCacheUpdate,
  flushMetadataCache,
  getMetadataCacheUpdates,
  loadLiveMetadataCache,
  updateMetadataCache,
} from "../../init-metadata.ts";
import { createTestState } from "../test-state.ts";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { ServerConnection } from "../../server-manager.ts";

const week = 7 * 86400000;
const definition = { command: "synthetic-server" };
const entry = (cachedAt = Date.now()) => ({
  configHash: computeServerHash(definition),
  cachedAt,
  tools: [{ name: "search", inputSchema: { type: "object" as const } }],
  resources: [],
});
let root: string;
const oldAgentDir = process.env["PI_CODING_AGENT_DIR"];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-cache-lifetime-"));
  process.env["PI_CODING_AGENT_DIR"] = root;
  mkdirSync(dirname(getMetadataCachePath()), { recursive: true });
});
afterEach(() => {
  if (oldAgentDir === undefined) {
    delete process.env["PI_CODING_AGENT_DIR"];
  } else {
    process.env["PI_CODING_AGENT_DIR"] = oldAgentDir;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("metadata cache lifetime", () => {
  it.each([
    ["SSH_AUTH_SOCK", ["host"]],
    ["MCP_TEST_SSH_AGENT", ["-oIdentityAgent=$MCP_TEST_SSH_AGENT", "host"]],
  ])("rechecks a frozen SSH catalog when %s changes its cwd dependency", (variable, args) => {
    const ssh = setGlobalServerDefinition({ command: "ssh", args }, true);
    try {
      vi.stubEnv("SSH_AUTH_SOCK", undefined);
      vi.stubEnv(variable, join(root, "agent.sock"));
      const portable = { ...entry(), configHash: computeServerHash(ssh) };
      saveMetadataCache({ version: 2, servers: { ssh: portable } });
      const cached = loadMetadataCache()?.servers["ssh"];
      assert.ok(cached && Object.isFrozen(cached));
      expect(isServerCacheUsable(cached, ssh)).toBe(true);
      vi.stubEnv(variable, "./agent.sock");
      expect(isServerCacheUsable(cached, ssh)).toBe(false);
      vi.stubEnv(variable, join(root, "agent.sock"));
      expect(isServerCacheUsable(cached, ssh)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses the last case-insensitive SSH agent environment override on Windows", () => {
    vi.stubGlobal("process", { ...process, platform: "win32" });
    try {
      const absolute = join(root, "agent.sock");
      expect(
        hasCwdSafeSshArgs(["host"], { SSH_AUTH_SOCK: absolute, Ssh_Auth_Sock: "./agent.sock" }),
      ).toBe(false);
      expect(
        hasCwdSafeSshArgs(["-oForwardAgent=$OTHER_AGENT", "host"], {
          ssh_auth_sock: absolute,
          OTHER_AGENT: "./agent.sock",
          other_agent: absolute,
        }),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reuses global stdio metadata across workspaces but isolates cwd-dependent and project servers", async () => {
    const host = await createTestExtensionContext();
    try {
      const configPath = join(root, "mcp.json");
      vi.stubEnv("MCP_TEST_AGENT_ABSOLUTE", join(root, "agent.sock"));
      vi.stubEnv("MCP_TEST_AGENT_RELATIVE", "./agent.sock");
      vi.stubEnv("MCP_TEST_AGENT_MISSING", undefined);
      vi.stubEnv("SSH_AUTH_SOCK", undefined);
      const relativeSocket = { SSH_AUTH_SOCK: "./agent.sock" };
      const portable = { command: "npx", args: ["mcp-remote", "https://example.test/mcp", "8787"] };
      const servers = {
        portable,
        ssh: { command: "ssh", args: ["-o", "ControlPath=~/.ssh/%C", "host", "~/bin/mcp"] },
        remote: { command: "/usr/bin/ssh", args: ["-p", "22", "host", "./scripts/server.js"] },
        literalTilde: { command: "node", args: ["~/bin/mcp"] },
        literalOption: { command: "node", args: ["--require=~/bin/mcp"] },
        relative: { command: "node", args: ["./server.mjs"] },
        script: { command: "node", args: ["scripts/server.js"] },
        key: { command: "ssh", args: ["-i", "./key", "host", "~/bin/mcp"] },
        config: { command: "ssh", args: ["-F./config", "host", "server"] },
        tildeConfig: { command: "ssh", args: ["-F", "~/cfg", "host"] },
        literalConfig: { command: "ssh", args: ["-F", "${HOME}/cfg", "host"] },
        tildeLog: { command: "ssh", args: ["-E", "~/log", "host"] },
        quotedProxy: { command: "ssh", args: ['-oProxyCommand="none"', "host"] },
        quotedLocal: { command: "ssh", args: ['-oLocalCommand="none"', "host"] },
        quotedHosts: { command: "ssh", args: ['-oKnownHostsCommand="NONE"', "host"] },
        certificate: { command: "ssh", args: ["-oCertificateFile=none", "host"] },
        agent: { command: "ssh", args: ["-oForwardAgent=agent.sock", "host"] },
        agentNone: { command: "ssh", args: ["-oForwardAgent=none", "host"] },
        agentFlag: { command: "ssh", args: ["-A", "host"], env: relativeSocket },
        agentYes: { command: "ssh", args: ["-o", "ForwardAgent=yes", "host"], env: relativeSocket },
        agentTrue: { command: "ssh", args: ["-oForwardAgent=true", "host"], env: relativeSocket },
        agentOff: { command: "ssh", args: ["-oForwardAgent=no", "host"], env: relativeSocket },
        agentAuth: { command: "ssh", args: ["host"], env: relativeSocket },
        emptyAgent: { command: "ssh", args: ["host"], env: { SSH_AUTH_SOCK: "" } },
        authSock: {
          command: "ssh",
          args: ["-oIdentityAgent=SSH_AUTH_SOCK", "host"],
          env: relativeSocket,
        },
        defaultAuth: { command: "ssh", args: ["-oIdentityAgent=SSH_AUTH_SOCK", "host"] },
        disabledAuth: {
          command: "ssh",
          args: ["-J", "jump", "-oIdentityAgent=none", "host"],
          env: relativeSocket,
        },
        fixedAuth: {
          command: "ssh",
          args: ["-oProxyJump=jump", "-oIdentityAgent=/tmp/agent.sock", "host"],
          env: relativeSocket,
        },
        forwardedAuth: {
          command: "ssh",
          args: ["-A", "-oIdentityAgent=none", "host"],
          env: relativeSocket,
        },
        bracedForward: {
          command: "ssh",
          args: ["-oForwardAgent=${MCP_TEST_AGENT_ABSOLUTE}", "host"],
        },
        bracedRelative: {
          command: "ssh",
          args: ["-oForwardAgent=${MCP_TEST_AGENT_RELATIVE}", "host"],
        },
        bracedOverride: {
          command: "ssh",
          args: ["-oForwardAgent=${MCP_TEST_AGENT_DIR}/agent.sock", "host"],
          env: { MCP_TEST_AGENT_DIR: root },
        },
        bracedIdentity: {
          command: "ssh",
          args: ["-oIdentityAgent=${MCP_TEST_AGENT_ABSOLUTE}", "host"],
        },
        missingAgent: { command: "ssh", args: ["-oForwardAgent=$MCP_TEST_AGENT_MISSING", "host"] },
        relativeAgent: {
          command: "ssh",
          args: ["-oForwardAgent=$MCP_TEST_AGENT_RELATIVE", "host"],
        },
        relativeOverride: {
          command: "ssh",
          args: ["-oForwardAgent=$MCP_TEST_AGENT_ABSOLUTE", "host"],
          env: { MCP_TEST_AGENT_ABSOLUTE: "./override.sock" },
        },
        absoluteOverride: {
          command: "ssh",
          args: ["-A", "-oForwardAgent=$MCP_TEST_AGENT_RELATIVE", "host"],
          env: {
            MCP_TEST_AGENT_RELATIVE: join(root, "override.sock"),
            SSH_AUTH_SOCK: join(root, "agent.sock"),
          },
        },
        tildeProvider: { command: "ssh", args: ["-oPKCS11Provider=~/lib/pkcs.so", "host"] },
        tildeSecurityKey: { command: "ssh", args: ["-oSecurityKeyProvider=~/lib/key.so", "host"] },
        tildeGlobalHosts: { command: "ssh", args: ["-oGlobalKnownHostsFile=~/hosts", "host"] },
        tildeXauth: { command: "ssh", args: ["-oXAuthLocation=~/xauth", "host"] },
        noneXauth: { command: "ssh", args: ["-oXAuthLocation=none", "host"] },
        identity: { command: "ssh", args: ["-o", "IdentityFile=./key", "host", "mcp"] },
        revoked: {
          command: "ssh",
          args: ["-o", "RevokedHostKeys=keys/revoked", "host", "~/bin/mcp"],
        },
        bareRevoked: {
          command: "ssh",
          args: ["-o", "RevokedHostKeys=revoked", "host", "~/bin/mcp"],
        },
        bareSecurityKey: { command: "ssh", args: ["-oSecurityKeyProvider=provider", "host"] },
        bareIdentityAlias: { command: "ssh", args: ["-oIdentityFile2=key", "host"] },
        bareProviderAlias: { command: "ssh", args: ["-oSmartcardDevice=provider", "host"] },
        portableAliases: {
          command: "ssh",
          args: ["-oIdentityFile2=~/.ssh/key", "-oSmartcardDevice=none", "host"],
        },
        bareKnownHosts: { command: "ssh", args: ["-oKnownHostsFile=hosts", "host"] },
        expandedProxy: {
          command: "ssh",
          args: ["-o", "ProxyCommand=/opt/bin/proxy${PWD}", "host", "~/bin/mcp"],
        },
        localShell: { command: "ssh", args: ["-oLocalCommand=/opt/bin/helper", "host"] },
        hostsShell: { command: "ssh", args: ["-oKnownHostsCommand=/opt/bin/helper", "host"] },
        hidden: { command: "ssh", args: ["-oFutureOption=.keys", "host", "~/bin/mcp"] },
        unknown: { command: "ssh", args: ["-oFutureOption=keys/file", "host", "~/bin/mcp"] },
        absoluteOptions: {
          command: "ssh",
          args: [
            "-o",
            "RevokedHostKeys=~/.ssh/revoked",
            "-oPKCS11Provider=/opt/pkcs.so",
            "-oProxyCommand=none",
            "-oLocalCommand=NoNe",
            "-oKnownHostsCommand=NONE",
            "-oForwardAgent=$MCP_TEST_AGENT_ABSOLUTE",
            "-A",
            "-oForwardAgent=true",
            "-oForwardAgent=false",
            "-oForwardAgent=yes",
            "-oForwardAgent=no",
            "-oForwardAgent=~/agent.sock",
            "-oCertificateFile=~/.ssh/id-cert",
            "-oIdentityFile=~/.ssh/id",
            "-oIdentityAgent=~/.ssh/agent",
            "-oUserKnownHostsFile=~/.ssh/known_hosts",
            "-oControlPath=none",
            "-oGlobalKnownHostsFile=none",
            "host",
            "~/bin/mcp",
          ],
        },
        localForward: {
          command: "ssh",
          args: ["-L", "./mcp.sock:/run/mcp.sock", "host", "~/bin/mcp"],
        },
        spacedForward: {
          command: "ssh",
          args: ["-L", "my dir/mcp.sock:/run/mcp.sock", "host", "~/bin/mcp"],
        },
        spacedOption: {
          command: "ssh",
          args: ["-o", 'LocalForward="my dir/mcp.sock" /run/mcp.sock', "host"],
        },
        remoteForward: { command: "ssh", args: ["-R", "1000:./local.sock", "host", "~/bin/mcp"] },
        dynamicSocket: { command: "ssh", args: ["-D", "./sock", "host"] },
        dynamicOption: { command: "ssh", args: ["-oDynamicForward=./sock", "host"] },
        dynamicVariable: { command: "ssh", args: ["-D${MCP_TEST_AGENT_RELATIVE}", "host"] },
        dynamicOptionVariable: {
          command: "ssh",
          args: ["-oDynamicForward=${MCP_TEST_AGENT_RELATIVE}", "host"],
        },
        localVariable: {
          command: "ssh",
          args: ["-L", "${MCP_TEST_AGENT_ABSOLUTE}:/tmp/x", "host"],
          env: { MCP_TEST_AGENT_ABSOLUTE: "./sock" },
        },
        remoteVariable: {
          command: "ssh",
          args: ["-R", "${MCP_TEST_SPEC}", "host"],
          env: { MCP_TEST_SPEC: "1000:./sock" },
        },
        localOptionVariable: {
          command: "ssh",
          args: ["-oLocalForward=${MCP_TEST_AGENT_RELATIVE} /tmp/x", "host"],
        },
        remoteOptionVariable: {
          command: "ssh",
          args: ["-oRemoteForward=/tmp/x ${MCP_TEST_AGENT_RELATIVE}", "host"],
        },
        missingVariable: { command: "ssh", args: ["-D", "${MCP_TEST_AGENT_MISSING}", "host"] },
        portableForwards: {
          command: "ssh",
          args: [
            "-D",
            "[::1]:1080",
            "-oDynamicForward=${MCP_TEST_AGENT_ABSOLUTE}",
            "-L",
            "${MCP_TEST_DIR}/local.sock:${MCP_TEST_AGENT_RELATIVE}",
            "-R",
            "${MCP_TEST_AGENT_RELATIVE}:${MCP_TEST_DIR}/target.sock",
            "-R",
            "${MCP_TEST_AGENT_RELATIVE}",
            "host",
          ],
          env: { MCP_TEST_DIR: root },
        },
        escapedListener: { command: "ssh", args: ["-L", "foo\\:bar/baz:/tmp/x", "host"] },
        escapedAbsoluteListener: {
          command: "ssh",
          args: ["-L", "\\/tmp/local.sock:/tmp/remote.sock", "host"],
        },
        escapedAbsoluteTarget: {
          command: "ssh",
          args: ["-R", "/tmp/remote.sock:\\/tmp/local.sock", "host"],
        },
        literalBackslash: { command: "ssh", args: ["-L", "[\\/tmp/local.sock]:/tmp/x", "host"] },
        escapedBackslash: { command: "ssh", args: ["-L", "\\\\/tmp/local.sock:/tmp/x", "host"] },
        escapedTarget: {
          command: "ssh",
          args: ["-R", "/run/r.sock:work/mcp\\:local.sock", "host"],
        },
        bracketedRemoteForward: {
          command: "ssh",
          args: ["-R", "/run/remote.sock:[./work/mcp:local.sock]", "host"],
        },
        bracketedLocalForward: {
          command: "ssh",
          args: ["-L", "[work:mcp/local.sock]:/run/remote.sock", "host"],
        },
        bracketedSockets: {
          command: "ssh",
          args: [
            "-L",
            "[/run/mcp:local.sock]:./remote.sock",
            "-R",
            "./remote.sock:[/run/mcp:local.sock]",
            "-o",
            "RemoteForward=/run/remote.sock [/run/mcp:other.sock]",
            "host",
          ],
        },
        localOption: {
          command: "ssh",
          args: ["-o", "LocalForward=tmp/mcp.sock /run/mcp.sock", "host"],
        },
        remoteOption: {
          command: "ssh",
          args: ["-oRemoteForward=/run/mcp.sock ./local.sock", "host"],
        },
        commentedRemote: {
          command: "ssh",
          args: ["-oRemoteForward=/run/r.sock ./a.sock #comment", "host"],
        },
        quotedHash: {
          command: "ssh",
          args: ['-oRemoteForward="/run/r #1.sock" ./a.sock #comment', "host"],
        },
        tildeListener: { command: "ssh", args: ["-L", "~/mcp.sock:host:22", "host"] },
        tildeTarget: { command: "ssh", args: ["-R", "1000:~/mcp.sock", "host"] },
        tildeLocalOption: { command: "ssh", args: ["-oLocalForward=~/mcp.sock host:22", "host"] },
        tildeRemoteOption: { command: "ssh", args: ["-oRemoteForward=1000 ~/mcp.sock", "host"] },
        remoteSocket: {
          command: "ssh",
          args: ["-L", "/run/mcp.sock:./remote.sock", "-R", "./remote.sock:/run/mcp.sock", "host"],
        },
      };
      writeFileSync(
        configPath,
        JSON.stringify({
          mcpServers: servers,
        }),
      );
      const resolveServer = (cwd: string) => {
        mkdirSync(cwd);
        writeFileSync(
          join(cwd, ".mcp.json"),
          JSON.stringify({ mcpServers: { project: portable } }),
        );
        const { config } = resolveHostConfig({
          pi: host.api,
          ctx: { ...host.context, cwd, isProjectTrusted: () => true },
          options: { configPath },
          sessionConfig: undefined,
        });
        return config.mcpServers;
      };
      const a = resolveServer(join(root, "a"));
      const b = resolveServer(join(root, "b"));
      for (const name of [...Object.keys(servers), "project"]) {
        const original = a[name];
        const other = b[name];
        assert.ok(original && other);
        const cached = { ...entry(), configHash: computeServerHash(original) };
        expect(isServerCacheValid(cached, original)).toBe(true);
        const cwdSensitive = ![
          "portable",
          "ssh",
          "remote",
          "remoteSocket",
          "portableAliases",
          "portableForwards",
          "bracketedSockets",
          "escapedAbsoluteListener",
          "escapedAbsoluteTarget",
          "absoluteOptions",
          "absoluteOverride",
          "tildeGlobalHosts",
          "defaultAuth",
          "emptyAgent",
          "bracedForward",
          "bracedOverride",
          "bracedIdentity",
        ].includes(name);
        expect
          .soft(isCwdSensitiveStdioServer(original), name)
          .toBe(cwdSensitive || original.command === "npx");
        expect.soft(computeServerHash(other) !== cached.configHash, name).toBe(cwdSensitive);
        expect.soft(isServerCacheUsable(cached, other), name).toBe(!cwdSensitive);
        expect.soft(isServerCacheValid(cached, other), name).toBe(!cwdSensitive);
      }
      assert.ok(a["relative"]);
      const cached = { ...entry(), configHash: computeServerHash(a["relative"]) };
      expect(isServerCacheUsable(cached, { ...a["relative"], cwd: join(root, "a") })).toBe(true);
      expect(
        isServerCacheUsable(cached, {
          ...a["relative"],
          cwd: join(root, "a"),
          protocolVersion: "auto",
        }),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await host.dispose();
    }
  });

  it.each(["", " \t", null])("reuses a command-only cache entry with inactive URL %j", (url) => {
    const cached = entry();
    const stdio = { ...definition, url };
    expect(isServerCacheValid(cached, stdio)).toBe(true);
    expect(computeServerHash(stdio)).toBe(cached.configHash);
  });

  it("preserves other projects' expired lazy metadata and prunes unusable future records", () => {
    const stale = entry(Date.now() - week - 1000);
    const future = entry(Date.now() + week);
    const unknown = { futureFormat: true, cachedAt: future.cachedAt };
    writeFileSync(
      getMetadataCachePath(),
      JSON.stringify({
        version: 2,
        servers: {
          "recovery-old": stale,
          old: stale,
          selected: stale,
          recent: entry(),
          unknown,
          "recovery-future": future,
          "selected-future": future,
        },
      }),
    );
    saveMetadataCache(
      { version: 2, servers: { current: entry(), "incoming-future": future } },
      true,
      ["selected", "selected-future"],
    );
    const stored = z
      .object({ servers: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(readFileSync(getMetadataCachePath(), "utf8")));
    expect(Object.keys(stored.servers).sort()).toEqual([
      "current",
      "incoming-future",
      "old",
      "recent",
      "recovery-old",
      "selected",
      "selected-future",
      "unknown",
    ]);
    expect(stored.servers["incoming-future"]).toEqual(future);
    expect(stored.servers["selected-future"]).toEqual(future);
    expect(stored.servers["selected"]).toEqual(stale);
    expect(isServerCacheUsable(loadMetadataCache()?.servers["old"], definition)).toBe(true);
    expect(stored.servers["unknown"]).toEqual(unknown);
    expect(isServerCacheValid(stored.servers["selected"], definition)).toBe(false);
  });

  it("rereads another process's merge rather than overwriting it with a retained snapshot", () => {
    saveMetadataCache({ version: 2, servers: { first: entry() } });
    expect(loadMetadataCache()?.servers["first"]?.tools[0]?.name).toBe("search");
    const child = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../fixtures/metadata-cache-writer.ts", import.meta.url)),
        JSON.stringify({ version: 2, servers: { external: entry() } }),
      ],
      { encoding: "utf8", env: process.env },
    );
    expect(child.status, child.stderr).toBe(0);
    saveMetadataCache({ version: 2, servers: { last: entry() } });
    const loaded = loadMetadataCache();
    assert.ok(loaded);
    expect(Object.keys(loaded.servers).sort()).toEqual(["external", "first", "last"]);
    const stored = z
      .object({
        servers: z.object({
          external: z.object({ tools: z.array(z.object({ name: z.string() })) }),
        }),
      })
      .parse(JSON.parse(readFileSync(getMetadataCachePath(), "utf8")));
    expect(stored.servers.external.tools[0]?.name).toBe("search");
  });

  const stagingFiles = () =>
    readdirSync(dirname(getMetadataCachePath())).filter((name) => name.endsWith(".tmp"));

  for (const mode of ["sync", "async"]) {
    const save = async () => {
      const cache = { version: 2, servers: { demo: entry() } };
      return mode === "sync" ? saveMetadataCache(cache) : saveMetadataCacheAsync(cache);
    };

    it(`removes the ${mode} staging file when writing fails`, async () => {
      // Create a real staging file but return a read-only descriptor so write fails with EBADF.
      const flags = constants.O_CREAT | constants.O_RDONLY;
      const { openSync } = fs;
      const { open } = fsPromises;
      const spy =
        mode === "sync"
          ? vi
              .spyOn(fs, "openSync")
              .mockImplementation((path, openMode, permissions) =>
                String(path).endsWith(".tmp")
                  ? openSync(path, flags)
                  : openSync(path, openMode, permissions),
              )
          : vi.spyOn(fsPromises, "open").mockImplementationOnce((path) => open(path, flags));
      syncBuiltinESMExports();
      try {
        await expect(save()).rejects.toMatchObject({ code: "EBADF", syscall: "write" });
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
      expect(stagingFiles()).toEqual([]);
    });

    it(`removes the ${mode} staging file when rename fails`, async () => {
      const path = getMetadataCachePath();
      mkdirSync(path);
      await expect(save()).rejects.toMatchObject({ syscall: "rename" });
      expect(statSync(path).isDirectory()).toBe(true);
      expect(stagingFiles()).toEqual([]);
    });
  }

  it("uses the async filesystem rename only for an async cache write", async () => {
    const path = getMetadataCachePath();
    const tmpPath = `${path}.${process.pid}.tmp`;
    const syncRename = vi.spyOn(fs, "renameSync");
    const asyncRename = vi.spyOn(fsPromises, "rename");
    syncBuiltinESMExports();
    try {
      expect(saveMetadataCache({ version: 2, servers: { demo: entry() } })).toBe("saved");
      expect(syncRename).toHaveBeenCalledExactlyOnceWith(tmpPath, path);
      expect(asyncRename).not.toHaveBeenCalled();
      syncRename.mockClear();

      const next = { ...entry(), instructions: "updated asynchronously" };
      expect(await saveMetadataCacheAsync({ version: 2, servers: { demo: next } })).toBe("saved");
      expect(asyncRename).toHaveBeenCalledExactlyOnceWith(tmpPath, path);
      expect(syncRename).not.toHaveBeenCalled();
      expect(loadMetadataCache()?.servers["demo"]).toEqual(next);
    } finally {
      syncRename.mockRestore();
      asyncRename.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("leaves fresh unchanged bytes on disk and fills a cold snapshot", () => {
    const path = getMetadataCachePath();
    const original = entry(Date.now() - 1000);
    const stored = JSON.stringify({ version: 2, servers: { demo: original } });
    writeFileSync(path, stored);
    const inode = statSync(path, { bigint: true }).ino;

    expect(saveMetadataCache({ version: 2, servers: { demo: entry() } })).toBe("saved");
    expect(statSync(path, { bigint: true }).ino).toBe(inode);
    expect(readFileSync(path, "utf8")).toBe(stored);

    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(loadMetadataCache()?.servers["demo"]).toEqual(original);
      expect(parse).not.toHaveBeenCalledWith(stored);
    } finally {
      parse.mockRestore();
    }
  });

  it("refreshes an older unchanged entry and immediately loads the new compact snapshot", () => {
    const path = getMetadataCachePath();
    writeFileSync(
      path,
      JSON.stringify({ version: 2, servers: { demo: entry(Date.now() - week / 2 - 1000) } }),
    );
    const old = loadMetadataCache();
    const incoming = { version: 2, servers: { demo: entry() } };
    expect(saveMetadataCache(incoming)).toBe("saved");
    const stored = readFileSync(path, "utf8");
    expect(stored).toBe(JSON.stringify(incoming));
    expect(Object.isFrozen(incoming.servers.demo)).toBe(false);

    const parse = vi.spyOn(JSON, "parse");
    try {
      const refreshed = loadMetadataCache();
      expect(refreshed).not.toBe(old);
      expect(refreshed?.servers["demo"]).toEqual(incoming.servers.demo);
      expect(parse).not.toHaveBeenCalledWith(stored);
    } finally {
      parse.mockRestore();
    }
  });

  it("observes atomic replacement even with an unchanged size and mtime, deletion, repair, and disabled reads", () => {
    const path = getMetadataCachePath();
    const first = JSON.stringify({ version: 2, servers: { one: entry() } });
    const second = first.replace('"one"', '"two"');
    const timestamp = new Date("2026-01-01T00:00:00Z");
    writeFileSync(path, first);
    utimesSync(path, timestamp, timestamp);
    expect(loadMetadataCache()?.servers["one"]).toBeDefined();
    writeFileSync(`${path}.replacement`, second);
    utimesSync(`${path}.replacement`, timestamp, timestamp);
    renameSync(`${path}.replacement`, path);
    expect(loadMetadataCache()?.servers["one"]).toBeUndefined();
    expect(loadMetadataCache()?.servers["two"]).toBeDefined();
    expect(loadMetadataCache(false)).toBeNull();
    unlinkSync(path);
    expect(loadMetadataCache()).toBeNull();
    writeFileSync(path, "invalid json");
    expect(loadMetadataCache()).toBeNull();
    writeFileSync(path, second);
    expect(loadMetadataCache()?.servers["two"]).toBeDefined();
  });

  it("does not share snapshots across agent directories", () => {
    saveMetadataCache({ version: 2, servers: { original: entry() } });
    expect(loadMetadataCache()?.servers["original"]).toBeDefined();
    process.env["PI_CODING_AGENT_DIR"] = join(root, "other");
    saveMetadataCache({ version: 2, servers: { other: entry() } });
    const other = loadMetadataCache();
    assert.ok(other);
    expect(Object.keys(other.servers)).toEqual(["other"]);
    process.env["PI_CODING_AGENT_DIR"] = root;
    const original = loadMetadataCache();
    assert.ok(original);
    expect(Object.keys(original.servers)).toEqual(["original"]);
  });

  it.each([NaN, Infinity, -Infinity, -1, 0, Date.now() + week])(
    "rejects invalid cachedAt %s",
    (cachedAt) => {
      expect(isServerCacheValid(entry(cachedAt), definition)).toBe(false);
    },
  );

  it("rejects recognized records with malformed descriptor collections", () => {
    expect(isServerCacheValid({ ...entry(), tools: "bad" }, definition)).toBe(false);
    expect(isServerCacheValid({ ...entry(), resources: {} }, definition)).toBe(false);
  });

  it.each([
    { tools: [{ name: 4 }] },
    { tools: [{ name: "search", inputSchema: { type: "array" } }] },
    { tools: [{ name: "search", inputSchema: { type: "object", required: [4] } }] },
    { tools: [{ name: "search", outputSchema: { $schema: 4 } }] },
    { tools: [{ name: "search", annotations: { readOnlyHint: "yes" } }] },
    { tools: [{ name: "search", execution: { taskSupport: "sometimes" } }] },
    { tools: [{ name: "search", icons: [{ src: "icon", theme: "other" }] }] },
    { tools: [{ name: "search", _meta: [] }] },
    { tools: [{ name: "search", uiVisibility: ["unknown"] }] },
    { resources: [{ name: "guide", uri: 4 }] },
    { resources: [{ name: "guide", uri: "docs://guide", annotations: { audience: ["app"] } }] },
    { prompts: [{ name: "brief", arguments: [{ name: "topic", required: "yes" }] }] },
  ])("omits malformed typed descriptors from reads but preserves them on disk: %j", (fields) => {
    const malformed = { ...entry(Date.now() - week - 1000), ...fields };
    writeFileSync(
      getMetadataCachePath(),
      JSON.stringify({ version: 2, servers: { malformed, valid: entry() } }),
    );
    expect(Object.keys(loadMetadataCache()?.servers ?? {})).toEqual(["valid"]);
    expect(isServerCacheValid(malformed, definition)).toBe(false);
    saveMetadataCache({ version: 2, servers: { current: entry() } });
    const stored = z
      .object({ servers: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(readFileSync(getMetadataCachePath(), "utf8")));
    expect(stored.servers["malformed"]).toEqual(malformed);
  });

  it("rejects non-finite numbers in native tool schemas", () => {
    const inputSchema = { type: "object", properties: { count: { enum: [Infinity] } } };
    const raw = { ...entry(), tools: [{ name: "search", inputSchema }] };
    expect(projectMetadataCache({ version: 2, servers: { raw } })?.servers).toEqual({});
  });

  it("keeps parsed schema trees immutable and rejects nested JSON number overflow per server", () => {
    const inputSchema = { type: "object", properties: { count: { enum: [42] } } };
    const valid = { ...entry(), tools: [{ name: "search", inputSchema }] };
    const encoded = JSON.stringify(valid);
    writeFileSync(
      getMetadataCachePath(),
      `{"version":2,"servers":{"invalid":${encoded.replace("[42]", "[1e999]")},"valid":${encoded}}}`,
    );
    const loaded = loadMetadataCache();
    expect(loaded?.servers).toEqual({ valid });
    const count = loaded?.servers["valid"]?.tools[0]?.inputSchema.properties?.["count"];
    assert.ok(count !== null && typeof count === "object" && "enum" in count);
    expect(Object.isFrozen(count)).toBe(true);
    expect(Object.isFrozen(count["enum"])).toBe(true);
  });

  it("retains raw schemas, reference fields and extensions through disk validation", () => {
    const raw = {
      ...entry(),
      tools: [
        {
          name: "search",
          inputSchema: {
            type: "object",
            properties: { query: { $ref: "#/$defs/query" } },
            $defs: { query: { type: "string" } },
            additionalProperties: false,
          },
          outputSchema: { "vendor/future-keyword": { arbitrary: [1, null, false] } },
          _meta: { ui: { resourceUri: "ui://search", visibility: ["model", "app"] } },
          "vendor/tool": { retained: true },
        },
      ],
      resources: [{ name: "guide", uri: "docs://guide", "vendor/resource": [1, 2] }],
      "vendor/cache": { retained: true },
    };
    writeFileSync(getMetadataCachePath(), JSON.stringify({ version: 2, servers: { raw } }));
    const loaded = loadMetadataCache();
    assert.ok(loaded?.servers["raw"]);
    expect(loaded.servers["raw"]).toEqual(raw);
    expect(isServerCacheValid(loaded.servers["raw"], definition)).toBe(true);
    saveMetadataCache(loaded);
    const stored: unknown = JSON.parse(readFileSync(getMetadataCachePath(), "utf8"));
    expect(stored).toEqual({ version: 2, servers: { raw } });
  });

  it.each([
    { priority: 0, lastModified: "2024-02-29T23:59:59.123456Z", valid: true },
    { priority: 1, lastModified: "2026-01-01T00:00:00+23:59", valid: true },
    { priority: -0.1, lastModified: "2026-01-01T00:00:00Z", valid: false },
    { priority: 1.1, lastModified: "2026-01-01T00:00:00Z", valid: false },
    { priority: 0.5, lastModified: "2026-02-29T00:00:00Z", valid: false },
    { priority: 0.5, lastModified: "not-a-date", valid: false },
    { priority: 0.5, lastModified: "2026-01-01T00:00:60Z", valid: false },
  ])("uses canonical resource annotation constraints on disk: %j", ({ valid, ...annotations }) => {
    const resource = { name: "guide", uri: "docs://guide", annotations };
    expect(ResourceSchema.safeParse(resource).success).toBe(valid);
    const raw = { ...entry(Date.now() + week), resources: [resource] };
    writeFileSync(getMetadataCachePath(), JSON.stringify({ version: 2, servers: { raw } }));
    expect(loadMetadataCache()?.servers["raw"]).toEqual(valid ? raw : undefined);
    saveMetadataCache({ version: 2, servers: { current: entry() } });
    const stored = z
      .object({ servers: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(readFileSync(getMetadataCachePath(), "utf8")));
    expect(stored.servers["raw"]).toEqual(valid ? undefined : raw);
  });

  it("validates native recursive inputs and persisted prompt projections without parsing away raw records", () => {
    const tool = {
      name: "search",
      inputSchema: {
        type: "object",
        properties: { query: { nested: [1, null, { $ref: "#/$defs/query" }] } },
        $defs: { query: { type: "string" } },
        "vendor/schema": [false, { future: true }],
      },
      annotations: { readOnlyHint: true, "vendor/annotation": "retained" },
      icons: [{ src: "data:image/png;base64,aA==", "vendor/icon": true }],
      "vendor/tool": { retained: true },
    };
    const prompt = {
      name: "brief",
      arguments: [{ name: "topic", required: true, "vendor/argument": [1, 2] }],
      // Not a CachedPrompt field; consumers use only its native field projection.
      icons: "opaque legacy extension",
      "vendor/prompt": { retained: true },
    };
    const nativeTool = ToolSchema.safeParse(tool);
    assert.ok(nativeTool.success);
    expect(nativeTool.data.inputSchema).toEqual(tool.inputSchema);
    expect(nativeTool.data).not.toEqual(tool);
    expect(
      PromptSchema.pick({ name: true, title: true, description: true, arguments: true }).safeParse(
        prompt,
      ).success,
    ).toBe(true);
    expect(PromptSchema.safeParse(prompt).success).toBe(false);
    const raw = { ...entry(), tools: [tool], prompts: [prompt] };
    const projected = projectMetadataCache({ version: 2, servers: { raw } });
    expect(projected?.servers["raw"]).toBe(raw);
    expect(projected?.servers["raw"]?.tools[0]).toBe(tool);
    expect(projected?.servers["raw"]?.prompts?.[0]).toBe(prompt);
    writeFileSync(getMetadataCachePath(), JSON.stringify({ version: 2, servers: { raw } }));
    const loaded = loadMetadataCache();
    assert.ok(loaded);
    expect(loaded.servers["raw"]).toEqual(raw);
    saveMetadataCache(loaded);
    const stored: unknown = JSON.parse(readFileSync(getMetadataCachePath(), "utf8"));
    expect(stored).toEqual({ version: 2, servers: { raw } });
  });

  it("projects matching enabled identities without losing the other raw catalogs on save", async () => {
    const other = { url: "https://other.example.test/mcp" };
    const servers = {
      current: entry(),
      disabled: entry(),
      stale: { ...entry(), configHash: computeServerHash(other) },
      invalid: { ...entry(), tools: "not an array" },
    };
    writeFileSync(getMetadataCachePath(), JSON.stringify({ version: 2, servers }));
    const selected = loadMetadataCache(true, {
      mcpServers: {
        current: definition,
        disabled: { ...definition, disabled: true },
        stale: definition,
        invalid: definition,
      },
    });
    assert.ok(selected?.servers["current"]);
    expect(Object.keys(selected.servers)).toEqual(["current"]);
    expect(Object.isFrozen(selected.servers["current"].tools)).toBe(true);
    const next = { ...selected.servers["current"], instructions: "changed" };
    saveMetadataCache({ version: 2, servers: { current: next } });
    const serialize = vi.spyOn(JSON, "stringify");
    try {
      await saveMetadataCacheAsync({
        version: 2,
        servers: { current: { ...next, instructions: "again" } },
      });
      expect(serialize.mock.calls.map(([value]): unknown => value)).not.toContainEqual(
        servers.stale,
      );
    } finally {
      serialize.mockRestore();
    }
    const persisted: unknown = JSON.parse(readFileSync(getMetadataCachePath(), "utf8"));
    expect(persisted).toEqual({
      version: 2,
      servers: { ...servers, current: { ...next, instructions: "again" } },
    });
    const switched = loadMetadataCache(true, { mcpServers: { stale: other } });
    expect(switched?.servers).toEqual({ stale: servers.stale });
    expect(Object.isFrozen(switched?.servers["stale"]?.tools)).toBe(true);
    expect(loadMetadataCache()?.servers["disabled"]).toEqual(servers.disabled);
  });

  it("prunes unmatched servers from the projected in-memory snapshot while preserving them on disk save", async () => {
    const otherDef = { command: "synthetic-other-project" };
    const matched = entry();
    const unmatched = { ...entry(), configHash: computeServerHash(otherDef) };
    const unknown = { futureFormat: true, cachedAt: Date.now() + week };
    writeFileSync(
      getMetadataCachePath(),
      JSON.stringify({ version: 2, servers: { matched, unmatched, unknown } }),
    );
    fs.chmodSync(getMetadataCachePath(), 0o644);

    const first = loadMetadataCache(true, { mcpServers: { matched: definition } });
    assert.ok(first?.servers["matched"]);
    expect(Object.keys(first.servers)).toEqual(["matched"]);
    expect(saveMetadataCache(first)).toBe("saved");
    expect(statSync(getMetadataCachePath()).mode & 0o777).toBe(0o600);
    expect(await saveMetadataCacheAsync(first)).toBe("saved");
    expect(loadMetadataCache(true, { mcpServers: { matched: definition } })).toBe(first);

    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const repeat = loadMetadataCache(true, { mcpServers: { matched: definition } });
      expect(repeat?.servers["matched"]).toBe(first.servers["matched"]);
      expect(parseSpy).not.toHaveBeenCalled();

      // Switching to a server omitted from the projected snapshot must reread disk.
      const switched = loadMetadataCache(true, { mcpServers: { unmatched: otherDef } });
      expect(switched?.servers["unmatched"]).toEqual(unmatched);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Re-project to `matched`, then verify an unfiltered load also rereads disk.
      loadMetadataCache(true, { mcpServers: { matched: definition } });
      parseSpy.mockClear();
      const full = loadMetadataCache();
      expect(Object.keys(full?.servers ?? {}).sort()).toEqual(["matched", "unmatched"]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }

    // After a projected load, saving an update must still preserve unmatched and unknown disk records.
    fs.chmodSync(getMetadataCachePath(), 0o644);
    const projected = loadMetadataCache(true, { mcpServers: { matched: definition } });
    assert.ok(projected);
    expect(await saveMetadataCacheAsync(projected)).toBe("saved");
    expect(statSync(getMetadataCachePath()).mode & 0o777).toBe(0o600);
    expect(loadMetadataCache(true, { mcpServers: { matched: definition } })).toBe(projected);
    const updated = { ...matched, instructions: "updated-after-projected-load" };
    expect(saveMetadataCache({ version: 2, servers: { matched: updated } })).toBe("saved");
    const persisted: unknown = JSON.parse(readFileSync(getMetadataCachePath(), "utf8"));
    expect(persisted).toEqual({
      version: 2,
      servers: { matched: updated, unmatched, unknown },
    });
  });

  it("reuses unchanged frozen server entries without reparsing the whole cache on save and supports async saves", async () => {
    const unchanged = entry(Date.now() - 1000);
    const updatedV1 = entry(Date.now() - week);
    expect(saveMetadataCache({ version: 2, servers: { unchanged, updated: updatedV1 } })).toBe(
      "saved",
    );
    const before = loadMetadataCache();
    assert.ok(before?.servers["unchanged"]);

    const updatedV2 = {
      ...entry(),
      tools: [
        { name: "search", inputSchema: { type: "object" as const } },
        { name: "extra", inputSchema: { type: "object" as const } },
      ],
    };
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      expect(await saveMetadataCacheAsync({ version: 2, servers: { updated: updatedV2 } })).toBe(
        "saved",
      );
      const parsedArgs = parseSpy.mock.calls.map(([input]) => input);
      expect(parsedArgs.some((text) => text.includes('"unchanged"'))).toBe(false);
    } finally {
      parseSpy.mockRestore();
    }

    const after = loadMetadataCache();
    assert.ok(after?.servers["unchanged"] && after.servers["updated"]);
    expect(after.servers["unchanged"]).toBe(before.servers["unchanged"]);
    expect(after.servers["updated"].tools).toEqual([
      { name: "search", inputSchema: { type: "object" } },
      { name: "extra", inputSchema: { type: "object" } },
    ]);
    expect(Object.isFrozen(updatedV2)).toBe(false);
  });

  it("validates a private parsed entry once and keeps strict validation for caller objects", () => {
    const current = { ...entry(), toolsFetchedAt: Date.now() };
    const cache = { version: 2, servers: { demo: current } };
    writeFileSync(getMetadataCachePath(), JSON.stringify(cache));
    const parsed = vi.spyOn(cacheFormat, "isParsedCacheEntry");
    const strict = vi.spyOn(cacheFormat, "isCacheEntry");
    try {
      expect(saveMetadataCache(cache)).toBe("saved");
      const stored = loadMetadataCache()?.servers["demo"];
      expect(stored).toEqual(current);
      expect(Object.isFrozen(stored?.tools)).toBe(true);
      expect(parsed).toHaveBeenCalledTimes(1);
      expect(strict).not.toHaveBeenCalled();
      expect(isServerCacheUsable(current, definition)).toBe(true);
      expect(strict).toHaveBeenCalledExactlyOnceWith(current);
      expect(Object.isFrozen(current.tools)).toBe(false);
    } finally {
      parsed.mockRestore();
      strict.mockRestore();
    }
  });

  it("reuses the live config projection and reports v2 for a queued-only cache", () => {
    const state = createTestState({
      config: { mcpServers: { demo: definition } },
      metadataCacheEnabled: true,
    });
    const pending = { ...entry(), instructions: "queued" };
    getMetadataCacheUpdates(state).entries.set("demo", pending);
    expect(loadLiveMetadataCache(state)).toEqual({ version: 2, servers: { demo: pending } });

    writeFileSync(
      getMetadataCachePath(),
      JSON.stringify({ version: 2, servers: { demo: entry(), otherProject: entry() } }),
    );
    const projected = loadMetadataCache(true, state.config, state.agentDir);
    expect(Object.keys(projected?.servers ?? {})).toEqual(["demo"]);
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(loadLiveMetadataCache(state)?.servers).toEqual({ demo: pending });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("looks up prior cache data only when a live catalog needs it and has no queued entry", async () => {
    const state = createTestState({ config: { mcpServers: { demo: definition } } });
    const connection: ServerConnection = {
      client: new Client({ name: "cache-collection", version: "1" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition,
      tools: [],
      resources: [{ name: "guide", uri: "docs://guide" }],
      resourceTemplates: [{ name: "template", uriTemplate: "docs://{id}" }],
      prompts: [],
      skillDiscoveryFailed: false,
      lastUsedAt: Date.now(),
      status: "connected",
    };
    const getConnection = vi.spyOn(state.manager, "getConnection").mockReturnValue(connection);
    const allConnections = vi.spyOn(state.manager, "getAllConnections");
    const updates = getMetadataCacheUpdates(state);
    const existing = vi.spyOn(updates, "getExisting");
    try {
      collectMetadataCacheUpdate(state, "demo", updates);
      flushMetadataCache(state);
      expect(updates.entries.size).toBe(0);
      expect(getConnection).not.toHaveBeenCalled();
      expect(allConnections).not.toHaveBeenCalled();

      state.metadataCacheEnabled = true;
      collectMetadataCacheUpdate(state, "demo", updates);
      connection.resources = [];
      connection.resourceTemplates = [];
      collectMetadataCacheUpdate(state, "demo", updates);
      expect(existing).not.toHaveBeenCalled();
      const queued = updates.entries.get("demo");
      expect(queued?.resources).toEqual([{ name: "guide", uri: "docs://guide" }]);
      expect(queued?.resourceTemplates).toEqual([{ name: "template", uriTemplate: "docs://{id}" }]);

      updates.save(state);
      collectMetadataCacheUpdate(state, "demo", updates);
      expect(existing).toHaveBeenCalledExactlyOnceWith(state);
      expect(updates.entries.get("demo")?.resources).toEqual(queued?.resources);
    } finally {
      await state.owner.stop();
      await state.manager.closeAll();
    }
  });

  it("skips redundant flushMetadataCache disk writes when connected server metadata is unchanged", async () => {
    const serverDef = { command: "synthetic-server" };
    const connection: ServerConnection = {
      client: new Client({ name: "flush-skip", version: "1" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition: serverDef,
      tools: [{ name: "ping", inputSchema: { type: "object" } }],
      resources: [],
      resourceTemplates: [],
      prompts: [],
      lastUsedAt: Date.now(),
      status: "connected",
    };
    const state = createTestState({
      metadataCacheEnabled: true,
      config: { mcpServers: { demo: serverDef } },
    });
    vi.spyOn(state.manager, "getConnection").mockImplementation((name) =>
      name === "demo" ? connection : undefined,
    );
    vi.spyOn(state.manager, "getAllConnections").mockImplementation(
      () => new Map([["demo", connection]]),
    );

    try {
      updateMetadataCache(state, "demo");
      const cachePath = getMetadataCachePath();
      const firstInode = statSync(cachePath, { bigint: true }).ino;
      const firstCachedAt = loadMetadataCache()?.servers["demo"]?.cachedAt;
      assert.ok(firstCachedAt !== undefined);

      // Flush with unchanged catalog must skip re-writing disk.
      flushMetadataCache(state);
      expect(statSync(cachePath, { bigint: true }).ino).toBe(firstInode);
      expect(loadMetadataCache()?.servers["demo"]?.cachedAt).toBe(firstCachedAt);

      // Same-turn background notifications collapse; explicit shutdown still drains immediately.
      connection.tools = [{ name: "temporary", inputSchema: { type: "object" } }];
      updateMetadataCache(state, "demo", { coalesce: true });
      connection.tools = [{ name: "last", inputSchema: { type: "object" } }];
      updateMetadataCache(state, "demo", { coalesce: true });
      expect(statSync(cachePath, { bigint: true }).ino).toBe(firstInode);
      await Promise.resolve();
      expect(loadMetadataCache()?.servers["demo"]?.tools[0]?.name).toBe("last");
      updateMetadataCache(state, "demo", { coalesce: true });

      // Replacing connection tools invalidates the saved snapshot and flushes to disk.
      connection.tools = [{ name: "pong", inputSchema: { type: "object" } }];
      flushMetadataCache(state);
      expect(loadMetadataCache()?.servers["demo"]?.tools.map((tool) => tool.name)).toEqual([
        "pong",
      ]);
    } finally {
      await state.owner.stop("test complete");
      await state.manager.closeAll();
    }
  });

  it("invalidates older server snapshots after a partial save merges an externally modified cache", async () => {
    const alphaDef = { command: "synthetic-alpha" };
    const betaDef = { command: "synthetic-beta" };
    const alphaConn: ServerConnection = {
      client: new Client({ name: "alpha-client", version: "1" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition: alphaDef,
      tools: [{ name: "alpha_live", inputSchema: { type: "object" } }],
      resources: [],
      resourceTemplates: [],
      prompts: [],
      lastUsedAt: Date.now(),
      status: "connected",
    };
    const betaConn: ServerConnection = {
      client: new Client({ name: "beta-client", version: "1" }),
      transport: InMemoryTransport.createLinkedPair()[0],
      definition: betaDef,
      tools: [{ name: "beta_live", inputSchema: { type: "object" } }],
      resources: [],
      resourceTemplates: [],
      prompts: [],
      lastUsedAt: Date.now(),
      status: "connected",
    };
    const connections = new Map<string, ServerConnection>([
      ["alpha", alphaConn],
      ["beta", betaConn],
    ]);
    const state = createTestState({
      metadataCacheEnabled: true,
      config: { mcpServers: { alpha: alphaDef, beta: betaDef } },
    });
    vi.spyOn(state.manager, "getConnection").mockImplementation((name) => connections.get(name));
    vi.spyOn(state.manager, "getAllConnections").mockImplementation(() => connections);

    try {
      // 1. Save alpha first.
      updateMetadataCache(state, "alpha");
      const alphaBefore = loadMetadataCache()?.servers["alpha"];
      assert.ok(alphaBefore);
      expect(alphaBefore.tools.map((tool) => tool.name)).toEqual(["alpha_live"]);

      // 2. Another session replaces alpha in the shared cache file.
      expect(
        saveMetadataCache({
          version: 2,
          servers: {
            alpha: {
              ...alphaBefore,
              tools: [{ name: "alpha_external_stale", inputSchema: { type: "object" } }],
              cachedAt: Date.now() + 1,
            },
          },
        }),
      ).toBe("saved");

      // 3. This session saves only beta; the locked input revision differs from alpha's save.
      updateMetadataCache(state, "beta");
      expect(loadMetadataCache()?.servers["alpha"]?.tools.map((tool) => tool.name)).toEqual([
        "alpha_external_stale",
      ]);
      expect(loadMetadataCache()?.servers["beta"]?.tools.map((tool) => tool.name)).toEqual([
        "beta_live",
      ]);

      // 4. Shutdown flush must NOT treat alpha as current; it must restore alpha_live alongside beta_live.
      flushMetadataCache(state);
      const flushed = loadMetadataCache();
      expect(flushed?.servers["alpha"]?.tools.map((tool) => tool.name)).toEqual(["alpha_live"]);
      expect(flushed?.servers["beta"]?.tools.map((tool) => tool.name)).toEqual(["beta_live"]);

      // 5. A subsequent flush with no intervening disk changes skips rewriting.
      const cachePath = getMetadataCachePath();
      const flushedInode = statSync(cachePath, { bigint: true }).ino;
      flushMetadataCache(state);
      expect(statSync(cachePath, { bigint: true }).ino).toBe(flushedInode);
    } finally {
      await state.owner.stop("test complete");
      await state.manager.closeAll();
    }
  });
});
