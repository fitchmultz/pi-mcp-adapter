import {
  appendFile,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
  type FileHandle,
  type FileReadResult,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import type * as fsTypes from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readMcpResult, retainMcpResult, saveMcpOutputStream } from "../../mcp-output-guard.ts";
import { createUiMessageHistory } from "../../ui-message-history.ts";

const io = vi.hoisted(() => ({ bytes: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof fsTypes>();
  return {
    ...fs,
    createReadStream: (...args: Parameters<typeof fs.createReadStream>) => {
      const stream = fs.createReadStream(...args);
      stream.on("data", (chunk) => {
        io.bytes += Buffer.byteLength(chunk);
      });
      return stream;
    },
  };
});

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of roots.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});
function hasSameRead(prototype: unknown, file: FileHandle): prototype is Pick<FileHandle, "read"> {
  return (
    typeof prototype === "object" &&
    prototype !== null &&
    "read" in prototype &&
    prototype.read === file.read
  );
}

async function readPrototype(ref: string): Promise<Pick<FileHandle, "read">> {
  const file = await open(ref);
  try {
    const prototype: unknown = Object.getPrototypeOf(file);
    if (!hasSameRead(prototype, file)) {
      throw new Error("FileHandle prototype does not expose its read method");
    }
    return prototype;
  } finally {
    await file.close();
  }
}
async function measureReads(ref: string) {
  const reads = vi.spyOn(await readPrototype(ref), "read").mockClear();
  io.bytes = 0;
  return async () => {
    const results: unknown[] = await Promise.all(
      reads.mock.results.map((result): unknown => result.value),
    );
    return io.bytes + sumReadBytes(results);
  };
}

function sumReadBytes(results: unknown[]): number {
  return results.reduce<number>((total, result) => {
    if (
      typeof result !== "object" ||
      result === null ||
      !("bytesRead" in result) ||
      typeof result.bytesRead !== "number"
    ) {
      throw new Error("FileHandle read did not return a byte count");
    }
    return total + result.bytesRead;
  }, 0);
}
async function root() {
  const path = await mkdtemp(join(tmpdir(), "mcp-index-"));
  roots.push(path);
  return path;
}
async function save(text: string, outputDirectory: string) {
  const saved = await saveMcpOutputStream(
    (async function* () {
      yield text;
    })(),
    outputDirectory,
  );
  expect(saved.error).toBeUndefined();
  assert.ok(saved.path !== undefined);
  return saved.path;
}

describe("incremental plain-result paging", () => {
  it.each(["object", "string"])(
    "reads bounded warm raw pages for a multi-MB retained JSON %s",
    async (kind) => {
      const outputDirectory = await root();
      const text = "x".repeat(65_534) + "\\\n" + "é😀\ufffd\\\n\0abc\n".repeat(320_000);
      const value = kind === "string" ? text : { text };
      const rendered = kind === "string" ? text : JSON.stringify(value);
      const { resultRef: ref } = await retainMcpResult(value, { outputDirectory });
      assert.ok(ref !== undefined);
      const read = (offset: number) =>
        readMcpResult({ ref, offset, limit: 1, format: "structured" }, { outputDirectory });
      const measure = await measureReads(ref);
      expect((await read(0)).details).toMatchObject({
        totalCharacters: rendered.length,
        nextOffset: 1,
      });
      expect(await measure()).toBeGreaterThan(3 * 1024 * 1024);
      const emoji = rendered.indexOf("😀");
      for (const offset of [0, 65_534, 65_535, emoji, rendered.length - 17, rendered.length - 1]) {
        const bytesRead = await measureReads(ref);
        const page = await read(offset);
        const expected = String.fromCodePoint(rendered.codePointAt(offset) ?? 0);
        assert("structuredContent" in page);
        expect(page.structuredContent.text).toBe(expected);
        expect(page.details).toMatchObject({
          totalCharacters: rendered.length,
          nextOffset: offset + expected.length < rendered.length ? offset + expected.length : null,
        });
        expect(await bytesRead()).toBeGreaterThan(0);
        expect(await bytesRead()).toBeLessThan(256 * 1024);
      }
      expect((await read(emoji + 1)).details).toMatchObject({ error: "result_read_failed" });
    },
  );

  it("reads only a sparse window on repeated early and late pages, keeping UTF16 totals", async () => {
    const outputDirectory = await root();
    const text = "é😀abc\n".repeat(300_000);
    const ref = await save(text, outputDirectory);
    const read = (offset: number) =>
      readMcpResult({ ref, offset, limit: 399 }, { outputDirectory });
    expect((await read(0)).details).toMatchObject({
      totalCharacters: text.length,
      nextOffset: 399,
    });
    const fileBytes = Buffer.byteLength(text);
    for (const offset of [399, text.length - 700, 0]) {
      const bytesRead = await measureReads(ref);
      const page = await read(offset);
      expect(page.content[0]?.text).toBe(text.slice(offset, offset + 399));
      expect(page.details).toMatchObject({
        totalCharacters: text.length,
        nextOffset: offset + 399,
      });
      // Each warm read verifies the full-content digest once, then seeks a sparse page window.
      expect(await bytesRead()).toBeGreaterThanOrEqual(fileBytes);
      expect(await bytesRead()).toBeLessThan(fileBytes + 512 * 1024);
    }
  });

  it("rejects a stale index after a same-size in-place rewrite inside one timestamp grain", async () => {
    const outputDirectory = await root();
    // Same byte length but different UTF-16 totals, so a stale cached total is observable.
    // Kept tiny so the cold read's awaits stay well inside one stat grain.
    const first = "x😀".repeat(4);
    const second = "abcd".repeat(5);
    expect(Buffer.byteLength(second)).toBe(Buffer.byteLength(first));
    const ref = await save(first, outputDirectory);
    expect((await readMcpResult({ ref, limit: 4 }, { outputDirectory })).content[0]?.text).toBe(
      "x😀x",
    );
    // Rewrite in place immediately so the stat grain has not advanced past the original write.
    await writeFile(ref, second);
    const page = await readMcpResult({ ref, limit: 4 }, { outputDirectory });
    expect(page.content[0]?.text).toBe("abcd");
    expect(page.details).toMatchObject({ totalCharacters: second.length, nextOffset: 4 });
  });

  it("advances a cached native history after accepted appends without rereading its prefix", async () => {
    const outputDirectory = await root();
    const history = createUiMessageHistory(outputDirectory);
    expect(history.append("prompts", "é😀".repeat(400_000))).toBeUndefined();
    const ref = history.messages.historyRef;
    assert.ok(ref !== undefined);
    await readMcpResult({ ref, limit: 40 }, { outputDirectory });
    expect(history.append("notifications", "new 😀 event")).toBeUndefined();
    const text = await readFile(ref, "utf8");
    const bytesRead = await measureReads(ref);
    const offset = text.length - 100;
    const page = await readMcpResult({ ref, offset, limit: 200 }, { outputDirectory });
    expect(page.content[0]?.text).toBe(text.slice(offset));
    expect(page.details).toMatchObject({ totalCharacters: text.length, nextOffset: null });
    const warmAfterAppend = Buffer.byteLength(text);
    expect(await bytesRead()).toBeGreaterThanOrEqual(warmAfterAppend);
    expect(await bytesRead()).toBeLessThan(warmAfterAppend + 256 * 1024);

    expect(history.append("prompts", "é😀".repeat(100_000))).toBeUndefined();
    const grown = await readFile(ref, "utf8");
    const late = grown.lastIndexOf("é");
    const firstDeltaBytes = await measureReads(ref);
    const tail = await readMcpResult({ ref, offset: late }, { outputDirectory });
    expect(tail.content[0]?.text).toBe(grown.slice(late));
    expect(tail.details).toMatchObject({ totalCharacters: grown.length, nextOffset: null });
    expect(await firstDeltaBytes()).toBeGreaterThanOrEqual(Buffer.byteLength(grown));
    expect(await firstDeltaBytes()).toBeLessThan(Buffer.byteLength(grown) + 256 * 1024);
    const warmBytes = await measureReads(ref);
    expect((await readMcpResult({ ref, offset: late }, { outputDirectory })).content[0]?.text).toBe(
      grown.slice(late),
    );
    expect(await warmBytes()).toBeGreaterThanOrEqual(Buffer.byteLength(grown));
    expect(await warmBytes()).toBeLessThan(Buffer.byteLength(grown) + 256 * 1024);
  });

  it("invalidates for external redaction with growth, same-size edits, truncation, rotation and removal", async () => {
    const outputDirectory = await root();
    const history = createUiMessageHistory(outputDirectory);
    history.append("prompts", "original ".repeat(20_000));
    const ref = history.messages.historyRef;
    assert.ok(ref !== undefined);
    const check = async (text: string) => {
      const page = await readMcpResult({ ref, limit: 50 }, { outputDirectory });
      expect(page.content[0]?.text).toBe(text.slice(0, 50));
      expect(page.details).toMatchObject({ totalCharacters: text.length });
    };
    await check(await readFile(ref, "utf8"));
    const prototype = await readPrototype(ref);
    const originalRead: (
      this: FileHandle,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => Promise<FileReadResult<Buffer>> = prototype.read;
    const redacted = "redacted😀 ".repeat(30_000);
    const reads = vi.spyOn(prototype, "read").mockImplementationOnce(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      const [buffer, offset, length, position] = args;
      if (
        !Buffer.isBuffer(buffer) ||
        typeof offset !== "number" ||
        typeof length !== "number" ||
        typeof position !== "number"
      ) {
        throw new Error("Expected positional FileHandle.read arguments");
      }
      const result = await originalRead.call(this, buffer, offset, length, position);
      await writeFile(ref, redacted);
      expect(history.append("notifications", "after edit")).toBeUndefined();
      return result;
    });
    await check(
      redacted + JSON.stringify({ category: "notifications", value: "after edit" }) + "\n",
    );
    reads.mockRestore();
    for (const text of ["redacted ".repeat(30_000), "replaced ".repeat(30_000), "short 😀"]) {
      await writeFile(ref, text);
      // A later native append must not bless an earlier external rewrite as append-only.
      expect(history.append("notifications", "after edit")).toBeUndefined();
      await check(await readFile(ref, "utf8"));
    }
    const replacement = join(outputDirectory, "replacement.txt");
    await writeFile(replacement, "rotated é😀");
    await rename(replacement, ref);
    await check("rotated é😀");
    await rm(ref);
    expect((await readMcpResult({ ref }, { outputDirectory })).details).toMatchObject({
      error: "result_read_failed",
    });
  });

  it("serves stable prefix snapshots while native appends interleave with cold and warm reads", async () => {
    const outputDirectory = await root();
    const history = createUiMessageHistory(outputDirectory);
    expect(history.append("prompts", "x".repeat(1_000_000) + "😀")).toBeUndefined();
    const ref = history.messages.historyRef;
    assert.ok(ref !== undefined);
    const prefix = await readFile(ref, "utf8");
    const prototype = await readPrototype(ref);
    const originalRead: (
      this: FileHandle,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => Promise<FileReadResult<Buffer>> = prototype.read;
    let appends = 0;
    const reads = vi.spyOn(prototype, "read").mockImplementation(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      const [buffer, offset, length, position] = args;
      if (
        !Buffer.isBuffer(buffer) ||
        typeof offset !== "number" ||
        typeof length !== "number" ||
        typeof position !== "number"
      ) {
        throw new Error("Expected positional FileHandle.read arguments");
      }
      const result = await originalRead.call(this, buffer, offset, length, position);
      expect(history.append("notifications", `live😀-${++appends}`)).toBeUndefined();
      return result;
    });
    const cold = await readMcpResult({ ref, limit: 12_000 }, { outputDirectory });
    expect(cold.content[0]?.text).toBe(prefix.slice(0, 12_000));
    expect(cold.details).toMatchObject({ totalCharacters: prefix.length, nextOffset: 12_000 });
    expect(appends).toBeGreaterThan(0);
    const beforeWarm = await readFile(ref, "utf8");
    reads.mockClear();
    const warm = await readMcpResult({ ref, limit: 12_000 }, { outputDirectory });
    expect(warm.content[0]?.text).toBe(beforeWarm.slice(0, 12_000));
    expect(warm.details).toMatchObject({ totalCharacters: beforeWarm.length, nextOffset: 12_000 });
    const results: unknown[] = await Promise.all(
      reads.mock.results.map((result): unknown => result.value),
    );
    expect(sumReadBytes(results)).toBeLessThan(2 * Buffer.byteLength(beforeWarm) + 128 * 1024);
    reads.mockRestore();
    const complete = await readFile(ref, "utf8");
    const bytesRead = await measureReads(ref);
    const offset = complete.lastIndexOf('{"category":');
    const tail = await readMcpResult({ ref, offset }, { outputDirectory });
    expect(tail.content[0]?.text).toBe(complete.slice(offset));
    expect(tail.details).toMatchObject({ totalCharacters: complete.length, nextOffset: null });
    expect(await bytesRead()).toBeLessThan(2 * Buffer.byteLength(complete) + 128 * 1024);
  });

  it("redecodes incomplete UTF8 on append and preserves access checks on warm indexes", async () => {
    const outputDirectory = await root();
    const ref = await save("prefix ", outputDirectory);
    await readMcpResult({ ref }, { outputDirectory });
    const emoji = Buffer.from("😀");
    for (const part of [emoji.subarray(0, 2), emoji.subarray(2)]) {
      await appendFile(ref, part);
      const text = await readFile(ref, "utf8");
      const page = await readMcpResult({ ref }, { outputDirectory });
      expect(page.content[0]?.text).toBe(text);
      expect(page.details).toMatchObject({ totalCharacters: text.length, nextOffset: null });
    }
    const otherRoot = await root();
    expect((await readMcpResult({ ref }, { outputDirectory: otherRoot })).details).toMatchObject({
      error: "result_read_failed",
    });
  });

  it("does not poison the cache when an append interleaves with a cold scan or a digest mismatch", async () => {
    const outputDirectory = await root();
    const history = createUiMessageHistory(outputDirectory);
    expect(history.append("prompts", "a".repeat(200_000))).toBeUndefined();
    const ref = history.messages.historyRef;
    assert.ok(ref !== undefined);

    const prototype = await readPrototype(ref);
    const originalRead: (
      this: FileHandle,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => Promise<FileReadResult<Buffer>> = prototype.read;

    // 1. Append during a cold scan: must not cache an interleaved SHA-256 digest.
    const coldPrefix = await readFile(ref, "utf8");
    vi.spyOn(prototype, "read").mockImplementationOnce(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      const [buffer, offset, length, position] = args;
      if (
        !Buffer.isBuffer(buffer) ||
        typeof offset !== "number" ||
        typeof length !== "number" ||
        typeof position !== "number"
      ) {
        throw new Error("Expected positional FileHandle.read arguments");
      }
      const result = await originalRead.call(this, buffer, offset, length, position);
      expect(history.append("notifications", "during-cold-scan")).toBeUndefined();
      return result;
    });
    const coldPage = await readMcpResult({ ref, limit: 40 }, { outputDirectory });
    expect(coldPage.details).toMatchObject({ totalCharacters: coldPrefix.length, nextOffset: 40 });

    // Next read performs a single clean cold scan (~1x bytes), not a failed digest + rescan (~2x bytes).
    const afterColdText = await readFile(ref, "utf8");
    const afterColdBytes = Buffer.byteLength(afterColdText);
    const cleanScanBytes = await measureReads(ref);
    const cleanPage = await readMcpResult({ ref, limit: 40 }, { outputDirectory });
    expect(cleanPage.details).toMatchObject({
      totalCharacters: afterColdText.length,
      nextOffset: 40,
    });
    const cleanReadTotal = await cleanScanBytes();
    expect(cleanReadTotal).toBeGreaterThanOrEqual(afterColdBytes);
    expect(cleanReadTotal).toBeLessThan(afterColdBytes * 1.5);

    // 2. Append during a verified warm read keeps incremental caching valid.
    vi.spyOn(prototype, "read").mockImplementationOnce(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      const [buffer, offset, length, position] = args;
      if (
        !Buffer.isBuffer(buffer) ||
        typeof offset !== "number" ||
        typeof length !== "number" ||
        typeof position !== "number"
      ) {
        throw new Error("Expected positional FileHandle.read arguments");
      }
      const result = await originalRead.call(this, buffer, offset, length, position);
      expect(history.append("notifications", "during-warm-read")).toBeUndefined();
      return result;
    });
    const warmPage = await readMcpResult({ ref, limit: 40 }, { outputDirectory });
    expect(warmPage.details).toMatchObject({
      totalCharacters: afterColdText.length,
      nextOffset: 40,
    });

    const afterWarmText = await readFile(ref, "utf8");
    const afterWarmBytes = Buffer.byteLength(afterWarmText);
    const warmTailOffset = afterWarmText.lastIndexOf("during-warm-read");
    const warmHitBytes = await measureReads(ref);
    const warmTail = await readMcpResult({ ref, offset: warmTailOffset }, { outputDirectory });
    expect(warmTail.content[0]?.text).toBe(afterWarmText.slice(warmTailOffset));
    expect(warmTail.details).toMatchObject({
      totalCharacters: afterWarmText.length,
      nextOffset: null,
    });
    const warmHitTotal = await warmHitBytes();
    expect(warmHitTotal).toBeGreaterThanOrEqual(afterWarmBytes);
    expect(warmHitTotal).toBeLessThan(afterWarmBytes + 128 * 1024);

    // 3. Append during a digestOf check that mismatches must not cache a partial digest after invalidate().
    vi.spyOn(prototype, "read").mockImplementationOnce(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      const [buffer, offset, length, position] = args;
      if (
        !Buffer.isBuffer(buffer) ||
        typeof offset !== "number" ||
        typeof length !== "number" ||
        typeof position !== "number"
      ) {
        throw new Error("Expected positional FileHandle.read arguments");
      }
      const result = await originalRead.call(this, buffer, offset, length, position);
      // Flip one byte seen by digestOf to force invalidate() while an append is certified.
      buffer[offset] = (buffer[offset] ?? 0) ^ 0xff;
      expect(history.append("notifications", "during-mismatch-digest")).toBeUndefined();
      return result;
    });
    const mismatchPage = await readMcpResult({ ref, limit: 40 }, { outputDirectory });
    expect(mismatchPage.details).toMatchObject({
      totalCharacters: afterWarmText.length,
      nextOffset: 40,
    });

    // Because invalidate() marked progress uncacheable, the next read does one 1x scan instead of 2x.
    const afterMismatchText = await readFile(ref, "utf8");
    const afterMismatchBytes = Buffer.byteLength(afterMismatchText);
    const postMismatchBytes = await measureReads(ref);
    const recoveredPage = await readMcpResult({ ref, limit: 40 }, { outputDirectory });
    expect(recoveredPage.details).toMatchObject({
      totalCharacters: afterMismatchText.length,
      nextOffset: 40,
    });
    const postMismatchTotal = await postMismatchBytes();
    expect(postMismatchTotal).toBeGreaterThanOrEqual(afterMismatchBytes);
    expect(postMismatchTotal).toBeLessThan(afterMismatchBytes * 1.5);
  });

  it("skips Buffer.byteLength chunk and per-character scans during warm plain reads", async () => {
    const outputDirectory = await root();
    const text = "aé中😀\n".repeat(4_000);
    const ref = await save(text, outputDirectory);
    // Warm the sparse index.
    const cold = await readMcpResult({ ref, limit: 200 }, { outputDirectory });
    expect(cold.details).toMatchObject({ totalCharacters: text.length, nextOffset: 200 });

    const byteLengthSpy = vi.spyOn(Buffer, "byteLength");
    const warm = await readMcpResult(
      { ref, offset: 500, limit: 120 },
      { outputDirectory, maxBytes: 400, maxLines: 10 },
    );
    expect(warm.details.error).toBeUndefined();
    expect(warm.content[0]?.text.length).toBeGreaterThan(0);
    expect(warm.content[0]?.text).toBe(text.slice(500, 500 + (warm.content[0]?.text.length ?? 0)));
    expect(byteLengthSpy).not.toHaveBeenCalled();
  });
});
