import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setGlobalServerDefinition } from "../../config-server-scope.ts";
import { resolveHostConfig } from "../../host-registered-servers.ts";
import { isCwdSensitiveStdioServer } from "../../host-reconcile.ts";
import {
  computeServerHash,
  isServerCacheUsable,
  isServerCacheValid,
  loadMetadataCache,
  saveMetadataCache,
} from "../../metadata-cache.ts";
import { hasCwdSafeSshArgs } from "../../stdio-cwd.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createCacheWorkspace, entry } from "./metadata-cache-fixture.ts";

describe("stdio cache workspace scope", () => {
  it.each([
    ["SSH_AUTH_SOCK", ["host"]],
    ["MCP_TEST_SSH_AGENT", ["-oIdentityAgent=$MCP_TEST_SSH_AGENT", "host"]],
  ])("rechecks a frozen SSH catalog when %s changes its cwd dependency", (variable, args) => {
    const { root } = createCacheWorkspace();
    const ssh = setGlobalServerDefinition({ command: "ssh", args }, true);
    vi.stubEnv("SSH_AUTH_SOCK", undefined);
    vi.stubEnv(variable, join(root, "agent.sock"));
    const portable = { ...entry(), configHash: computeServerHash(ssh) };
    saveMetadataCache({ version: 2, servers: { ssh: portable } });
    const cached = loadMetadataCache()?.servers["ssh"];
    assert.ok(cached);
    expect(isServerCacheUsable(cached, ssh)).toBe(true);
    vi.stubEnv(variable, "./agent.sock");
    expect(isServerCacheUsable(cached, ssh)).toBe(false);
    vi.stubEnv(variable, join(root, "agent.sock"));
    expect(isServerCacheUsable(cached, ssh)).toBe(true);
  });

  it("uses the last case-insensitive SSH agent environment override on Windows", () => {
    const { root } = createCacheWorkspace();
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
    const { root } = createCacheWorkspace();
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
});
