import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";

const worker = fileURLToPath(new URL("../fixtures/credential-lock-worker.ts", import.meta.url));
const firstUrl = "https://first.invalid/mcp";
const secondUrl = "https://second.invalid/mcp";
const original = {
  tokens: { accessToken: "x".repeat(5000), refreshToken: "refresh" },
  clientInfo: { clientId: "first-client" },
  codeVerifier: "verifier",
  oauthState: "state",
  futureMetadata: { kept: true },
  serverUrl: firstUrl,
};
const other = {
  tokens: { accessToken: "second-token" },
  clientInfo: { clientId: "second-client" },
  serverUrl: secondUrl,
};

function lockFixture() {
  const home = mkdtempSync(join(tmpdir(), "credential-lock-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const store = join(home, "keyring.json");
  writeFileSync(store, "{}");
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: join(home, "agent"),
    PI_MCP_ADAPTER_FAKE_NATIVE_KEYRING: store,
  };
  const competitorEnv = {
    ...env,
    PI_CODING_AGENT_DIR: join(home, "other-agent"),
    FITCH_MCP_OAUTH_DIR: join(home, "other-oauth"),
  };
  function start(
    action: string,
    options: { url?: string; pause?: boolean; competitor?: boolean } = {},
  ) {
    const child = spawn(process.execPath, [worker, action, options.url ?? firstUrl], {
      env: {
        ...(options.competitor === true ? competitorEnv : env),
        PI_MCP_ADAPTER_PAUSE_CHUNK_READ: options.pause === true ? "1" : "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data: string) => {
      stdout += data;
    });
    child.stderr.on("data", (data: string) => {
      stderr += data;
    });
    const closed = once(child, "close");
    onTestFinished(async () => {
      child.kill("SIGKILL");
      await closed;
    });
    return {
      release: () => child.stdin.end("x"),
      async ready() {
        return await Promise.race([
          once(child.stdout, "data").then((data: unknown) => z.tuple([z.string()]).parse(data)[0]),
          closed.then(() => {
            throw new Error(`Credential worker ${action} exited before it paused: ${stderr}`);
          }),
        ]);
      },
      async result({ status = 0, prefix = "" } = {}) {
        expect(await closed, stderr).toEqual([status, null]);
        const receipt: unknown = JSON.parse(stdout.slice(prefix.length));
        return receipt;
      },
    };
  }
  return {
    start,
    snapshot: () => readFileSync(store, "utf8"),
    run: (action: string) => {
      const result = spawnSync(process.execPath, [worker, action, firstUrl], {
        env: competitorEnv,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const receipt: unknown = JSON.parse(result.stdout);
      return receipt;
    },
  };
}

const reading = "reading-chunk\n";
const updatedCredential = z.object({
  entry: z.object({ tokens: z.object({ catalogGrantId: z.string().min(1) }) }),
});

function expectUpdatedCredential(receipt: unknown, entry: Omit<typeof original, "codeVerifier">) {
  const { catalogGrantId } = updatedCredential.parse(receipt).entry.tokens;
  expect(receipt).toEqual({
    entry: { ...entry, tokens: { accessToken: "updated-token", catalogGrantId } },
    other,
  });
}

describe("cross-process OAuth credential locking", () => {
  it(
    "serves HTTP handshakes and tool calls while another process reads the same credential",
    { timeout: 15_000 },
    async () => {
      const { start } = lockFixture();
      const http = start("http");
      const announcement = await http.ready();
      const { url } = z.object({ url: z.string() }).parse(JSON.parse(announcement));
      const reader = start("read", { url, pause: true });
      expect(await reader.ready()).toBe(reading);
      http.release();
      expect(await http.result({ prefix: announcement })).toMatchObject({
        first: { content: [{ type: "text", text: "authorized" }] },
        second: { content: [{ type: "text", text: "authorized" }] },
      });
      reader.release();
      expect(await reader.result({ prefix: reading })).toMatchObject({
        entry: { tokens: { accessToken: original.tokens.accessToken } },
      });
    },
  );

  it(
    "protects a chunked read from field updates and logout, then permits writes after release",
    { timeout: 30_000 },
    async () => {
      const { start, run, snapshot } = lockFixture();
      expect(run("seed")).toEqual({ entry: original, other });
      const before = snapshot();
      const reader = start("read", { pause: true });
      expect(await reader.ready()).toBe(reading);
      const contenders = ["update", "clear", "client", "logout"].map((action) => ({
        action,
        worker: start(action, { competitor: true }),
      }));
      for (const contender of contenders) {
        expect(await contender.worker.result({ status: 1 })).toEqual({
          error: {
            code: "OAUTH_CREDENTIAL_STORE_UNAVAILABLE",
            operation: contender.action === "logout" ? "remove" : "write",
            message:
              "OAuth credential storage is busy in another process. Retry after its operation finishes.",
          },
        });
      }
      expect(snapshot()).toBe(before);
      expect(run("inspect")).toEqual({ status: "present", entry: original });
      reader.release();
      expect(await reader.result({ prefix: reading })).toEqual({ entry: original, other });

      const { codeVerifier: _removed, ...cleared } = original;
      expect(run("clear")).toEqual({ entry: cleared, other });
      expectUpdatedCredential(run("update"), cleared);
    },
  );

  it(
    "reads the replacement after a brief concurrent token rotation finishes",
    { timeout: 15_000 },
    async () => {
      const { start, run } = lockFixture();
      expect(run("seed")).toEqual({ entry: original, other });
      const writer = start("update", { pause: true });
      expect(await writer.ready()).toBe(reading);
      const reader = start("read", { competitor: true });
      const release = setTimeout(() => writer.release(), 350);
      onTestFinished(() => clearTimeout(release));
      const written = await writer.result({ prefix: reading });
      expectUpdatedCredential(written, original);
      expect(await reader.result()).toEqual(written);
    },
  );
});

it(
  "does not keep Node alive waiting for a contended unreferenced async lock",
  { timeout: 10_000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), "credential-unref-lock-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const path = join(home, "wait.sqlite");
    const workerPath = fileURLToPath(
      new URL("../fixtures/storage-lock-worker.ts", import.meta.url),
    );
    const holder = spawn(process.execPath, [workerPath, "lock", path], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = once(holder, "close");
    try {
      holder.stdout.setEncoding("utf8");
      expect(await once(holder.stdout, "data")).toEqual(["locked\n"]);
      const script = `
      import { withAsyncStorageLock } from ${JSON.stringify(new URL("../../storage-lock.ts", import.meta.url).href)};
      void withAsyncStorageLock(${JSON.stringify(path)}, async () => {}, { mode: "write", timeoutMs: 15_000, ref: false });
    `;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(result.status, result.stderr).toBe(0);
    } finally {
      holder.kill("SIGKILL");
      await closed;
    }
  },
);
