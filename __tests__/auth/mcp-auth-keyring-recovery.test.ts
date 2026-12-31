import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import {
  clearAllCredentials,
  getAuthForUrl,
  inspectAuthForUrl,
  saveAuthEntry,
} from "../../mcp-auth.ts";

const identity = { serverName: "recovered", serverUrl: "https://example.com/mcp" };
const entry = { tokens: { accessToken: "x".repeat(5000) } };
const keyctlPrelude = `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" != "session" ] || [ "$2" != "-" ]; then exit 64; fi
shift 2
`;

function recoveryFixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-mcp-keyring-recovery-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const keyctl = join(directory, "keyctl");
  const helper = join(directory, "helper.cjs");
  const store = join(directory, "store.json");
  copyFileSync(new URL("../fixtures/file-keyring.cjs", import.meta.url), helper);
  vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "keyrevoked");
  vi.stubEnv("PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY", "1");
  vi.stubEnv("PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY", undefined);
  vi.stubEnv("PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL", keyctl);
  vi.stubEnv("PI_MCP_ADAPTER_KEYRING_RECOVERY_NODE", process.execPath);
  vi.stubEnv("PI_MCP_ADAPTER_KEYRING_RECOVERY_HELPER", helper);
  vi.stubEnv("PI_MCP_ADAPTER_FAKE_KEYRING_STORE", store);
  vi.stubEnv("PI_MCP_ADAPTER_FAKE_KEYRING_FAIL", undefined);
  writeFileSync(keyctl, `${keyctlPrelude}exec "$@"\n`, { mode: 0o755 });
  return {
    directory,
    keyctl,
    store,
    readStore: () =>
      z.record(z.string(), z.string()).parse(JSON.parse(readFileSync(store, "utf8"))),
  };
}

describe.skipIf(process.platform === "win32")("Linux session keyring recovery", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("round-trips and removes large credentials through the recovery subprocess", async () => {
    const { readStore } = recoveryFixture();
    await saveAuthEntry(identity, entry);
    expect(await getAuthForUrl(identity)).toEqual({ ...entry, serverUrl: identity.serverUrl });
    await clearAllCredentials(identity);
    expect(await inspectAuthForUrl(identity)).toEqual({ status: "absent" });
    expect(readStore()).toEqual({});
  });

  it("reports missing stored chunks as unavailable instead of signed out", async () => {
    const { store, readStore } = recoveryFixture();
    await saveAuthEntry(identity, entry);
    const records = readStore();
    const chunk = z
      .string()
      .parse(Object.keys(records).find((account) => account.includes(".chunk.")));
    delete records[chunk];
    writeFileSync(store, JSON.stringify(records));
    expect(await inspectAuthForUrl(identity)).toEqual({
      status: "unavailable",
      message:
        "OAuth credential record is incomplete or corrupted. Run /mcp logout <server> and sign in again.",
    });
  });

  it("lets the event loop run while waiting for keyctl", async () => {
    const { directory, keyctl } = recoveryFixture();
    const marker = join(directory, "event-loop-ticked");
    vi.stubEnv("PI_MCP_TEST_RECOVERY_TICK", marker);
    writeFileSync(
      keyctl,
      `${keyctlPrelude}for _ in $(seq 1 200); do
  if [ -f "$PI_MCP_TEST_RECOVERY_TICK" ]; then exec "$@"; fi
  sleep 0.01
done
exit 77
`,
    );
    const timer = setTimeout(() => writeFileSync(marker, "ticked"), 25);
    onTestFinished(() => clearTimeout(timer));
    const small = { tokens: { accessToken: "non-blocking-token" } };
    await saveAuthEntry(identity, small);
    expect(await getAuthForUrl(identity)).toEqual({ ...small, serverUrl: identity.serverUrl });
  });

  it("does not run keyctl for generic secure-store failures", async () => {
    const { keyctl, store } = recoveryFixture();
    vi.stubEnv("PI_MCP_ADAPTER_TEST_AUTH_STORE", "unavailable");
    writeFileSync(
      keyctl,
      '#!/usr/bin/env bash\n: > "$PI_MCP_ADAPTER_FAKE_KEYRING_STORE"\nexit 99\n',
    );
    await expect(getAuthForUrl(identity)).rejects.toThrow(
      /Failed to read OAuth credentials.*OS secure credential store/,
    );
    expect(existsSync(store)).toBe(false);
  });
});
