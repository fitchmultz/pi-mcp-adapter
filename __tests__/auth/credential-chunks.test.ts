import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  readSecureAuthPayloadFromStore,
  removeAuthEntryFromStore,
  writeSecureAuthEntryToStore,
} from "../../credential-payloads.ts";
import {
  formatOAuthCredentialStoreUnavailable,
  OAuthCredentialStoreError,
} from "../../credential-store-errors.ts";
import type { AuthSecretStore } from "../../keyring-store.ts";

const server = "test";
const account = "account";
const stale = `${account}.stale`;
const small = { tokens: { accessToken: "small-token" } };
const large = { tokens: { accessToken: "a".repeat(5000) } };

function storeFixture(encode = (value: string) => value) {
  const records = new Map<string, string>();
  const store = {
    read: (name: string) => Promise.resolve(records.get(name)),
    write: vi.fn<AuthSecretStore["write"]>((name, value) => {
      records.set(name, encode(value));
      return Promise.resolve();
    }),
    remove: vi.fn<AuthSecretStore["remove"]>((name) => {
      records.delete(name);
      return Promise.resolve();
    }),
  } satisfies AuthSecretStore;
  return {
    records,
    store,
    write: (entry: typeof small) => writeSecureAuthEntryToStore(store, server, account, entry),
    read: () => readSecureAuthPayloadFromStore(store, server, account),
    logout: () => removeAuthEntryFromStore(store, server, account),
    chunks: () => [...records.keys()].filter((key) => key.startsWith(`${account}.chunk.`)),
  };
}

describe("OAuth credentials in bounded secure stores", () => {
  it.each([
    { platform: "linux", boundary: 1800 },
    { platform: "win32", boundary: 1200 },
  ])(
    "round-trips astral characters at the $platform record boundary",
    async ({ platform, boundary }) => {
      const { read, write, chunks } = storeFixture((value) => {
        if (platform === "win32" && Buffer.byteLength(value, "utf16le") > 2560) {
          throw new Error("Credential Manager record too large");
        }
        return Buffer.from(value, "utf8").toString("utf8");
      });
      const offset = JSON.stringify({ tokens: { accessToken: "" } }).indexOf('""') + 1;
      const tokens = { accessToken: `${"x".repeat(boundary - offset - 1)}💡${"🔑".repeat(1000)}` };
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: platform });
      let written: Promise<void>;
      try {
        written = write({ tokens });
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
      await written;
      expect(chunks().length).toBeGreaterThan(1);
      await expect(read()).resolves.toMatchObject({ payload: JSON.stringify({ tokens }) });
    },
  );

  it.each(["missing", "tampered"])("reports recovery guidance for a %s chunk", async (damage) => {
    const { chunks, read, records, write } = storeFixture();
    await write(large);
    const chunk = z.string().parse(chunks()[0]);
    if (damage === "missing") {
      records.delete(chunk);
    } else {
      records.set(chunk, z.string().parse(records.get(chunk)).replace("aaaa", "bbbb"));
    }

    const error: unknown = await read().catch((failure: unknown) => failure);
    if (!(error instanceof OAuthCredentialStoreError)) {
      throw new Error("Expected an OAuth read failure");
    }
    expect(error).toMatchObject({ code: "OAUTH_CREDENTIAL_STORE_UNAVAILABLE", operation: "read" });
    expect(formatOAuthCredentialStoreUnavailable(error)).toBe(
      "OAuth credential record is incomplete or corrupted. Run /mcp logout <server> and sign in again.",
    );
  });

  it("keeps committed credentials readable after an identical rewrite fails midway", async () => {
    const { chunks, read, records, store, write } = storeFixture();
    await write(large);
    const interrupted = z.string().parse(chunks()[1]);
    const backendWrite = store.write.getMockImplementation();
    if (backendWrite === undefined) {
      throw new Error("No secure-store writer");
    }
    store.write.mockImplementation((key, value) =>
      key === interrupted ? Promise.reject(new Error("keyring busy")) : backendWrite(key, value),
    );
    await expect(write(large)).rejects.toBeInstanceOf(OAuthCredentialStoreError);
    expect(records.has(interrupted)).toBe(true);
    await expect(read()).resolves.toMatchObject({ payload: JSON.stringify(large) });
  });

  it.each([false, true])(
    "removes old chunks when rotating and logging out (cleanup fails: %s)",
    async (fails) => {
      const { chunks, logout, read, records, store, write } = storeFixture();
      await write(large);
      const obsolete = z.string().parse(chunks()[1]);
      if (fails) {
        store.remove.mockRejectedValueOnce(new Error("keyring busy"));
      }
      await write(small);
      expect(records.has(obsolete)).toBe(false);
      expect(chunks().length > 0).toBe(fails);
      await expect(read()).resolves.toMatchObject({ payload: JSON.stringify(small) });
      await logout();
      expect(records.size).toBe(0);
    },
  );

  it("removes later chunks even when several deletions fail", async () => {
    const { chunks, logout, records, store, write } = storeFixture();
    await write(large);
    const last = z.string().parse(chunks()[2]);
    const first = new Error("first failed");
    const second = new Error("second failed");
    store.remove.mockRejectedValueOnce(first).mockRejectedValueOnce(second);
    await expect(logout()).rejects.toMatchObject({ cause: { errors: [first, second] } });
    expect(records.has(last)).toBe(false);
    expect(records.has(account)).toBe(true);
  });

  it("keeps original credentials after an oversized write", async () => {
    const { read, write } = storeFixture();
    await write(small);
    await expect(write({ tokens: { accessToken: "x".repeat(1800 * 1025) } })).rejects.toThrow(
      /OS secure credential store/,
    );
    await expect(read()).resolves.toMatchObject({ payload: JSON.stringify(small) });
  });
});

function staleRefs(counts: readonly number[], firstDigest = "0123456789abcde0") {
  return JSON.stringify({
    __piMcpAdapterOAuthStaleChunks: 1,
    staleChunks: counts.map((chunkCount, index) => ({
      chunkCount,
      chunkDigest: index === 0 ? firstDigest : `0123456789abcde${index}`,
    })),
  });
}

function storedManifest(records: Map<string, string>) {
  return z
    .object({ chunkCount: z.number(), chunkDigest: z.string() })
    .parse(JSON.parse(z.string().parse(records.get(account))));
}

describe("persisted OAuth cleanup bookkeeping", () => {
  it.each([{ counts: [1e20] }, { counts: [1024, 1024, 1024, 1024, 1] }])(
    "logs out without walking malformed chunk counts ($counts)",
    async ({ counts }) => {
      const { logout, records, store, write } = storeFixture();
      await write(small);
      records.set(stale, staleRefs(counts));
      const backendRemove = store.remove.getMockImplementation();
      if (backendRemove === undefined) {
        throw new Error("No secure-store remover");
      }
      store.remove.mockImplementation((key) =>
        key === account || key === stale
          ? backendRemove(key)
          : Promise.reject(new Error("unexpected chunk")),
      );
      await logout();
      expect(records.size).toBe(0);
    },
  );

  it.each(["not JSON", staleRefs([])])(
    "retries cleanup of unusable bookkeeping (%s)",
    async (payload) => {
      const { read, records, store, write } = storeFixture();
      records.set(stale, payload);
      store.write.mockRejectedValueOnce(new Error("commit failed"));
      await expect(write(small)).rejects.toBeInstanceOf(OAuthCredentialStoreError);
      expect(records.get(stale)).toBe(payload);
      store.remove.mockRejectedValueOnce(new Error("cleanup failed"));
      await write(small);
      await expect(read()).resolves.toMatchObject({ payload: JSON.stringify(small) });
      expect(records.get(stale)).toBe(payload);
      await write(small);
      expect(records.has(stale)).toBe(false);
    },
  );

  it("preserves the committed payload if draining cleanup at capacity fails", async () => {
    const { read, records, store, write } = storeFixture();
    await write(large);
    records.set(stale, staleRefs([1024, 1024, 1024, 1024]));
    store.remove.mockRejectedValueOnce(new Error("keyring busy"));
    await expect(write(small)).rejects.toBeInstanceOf(OAuthCredentialStoreError);
    await expect(read()).resolves.toMatchObject({ payload: JSON.stringify(large) });
    await write(small);
    await expect(read()).resolves.toMatchObject({ payload: JSON.stringify(small) });
    expect(records.size).toBe(1);
  });

  it("does not treat the current payload as obsolete if its stale reference has a different count", async () => {
    const { logout, read, records, store, write } = storeFixture();
    await write(large);
    const { chunkCount, chunkDigest } = storedManifest(records);
    records.set(stale, staleRefs([chunkCount + 1], chunkDigest));
    const failure = new Error("could not remove stale record");
    const backendRemove = store.remove.getMockImplementation();
    if (backendRemove === undefined) {
      throw new Error("No secure-store remover");
    }
    store.remove.mockImplementation((key) =>
      key === stale ? Promise.reject(failure) : backendRemove(key),
    );
    await expect(logout()).rejects.toMatchObject({ cause: failure });
    await expect(read()).resolves.toMatchObject({ payload: JSON.stringify(large) });
  });

  it("keeps current chunks when draining conflicting stale refs before a failed rotation", async () => {
    const { read, records, store, write } = storeFixture();
    await write(large);
    records.set(stale, staleRefs([1024, 1024, 1024, 1024], storedManifest(records).chunkDigest));
    store.write.mockRejectedValueOnce(new Error("replacement write failed"));
    await expect(
      write({ tokens: { accessToken: "replacement".repeat(500) } }),
    ).rejects.toBeInstanceOf(OAuthCredentialStoreError);
    await expect(read()).resolves.toMatchObject({ payload: JSON.stringify(large) });
  });
});
