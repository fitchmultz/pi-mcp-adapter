import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { tempDir } from "../fixtures/temp-dir.ts";
import { createUiMessageHistory } from "../../ui-message-history.ts";
import {
  guardMcpOutput,
  readMcpResult,
  resolveMcpOutputGuardOptions,
  retainMcpResult,
} from "../../mcp-output-guard.ts";
import { utf8CodePointBytes, utf8Head } from "../../mcp-output-preview.ts";
import { summarizeMcpResult } from "../../mcp-output-summary.ts";
import { roundTripsThroughJson, sliceWholeCodePoints } from "../../mcp-output-values.ts";
import { nativeMcpResult, withMcpScriptOutput } from "../../mcp-script-output.ts";

describe("retained output directory", () => {
  it("shares one private directory across concurrent artifacts and history, then recovers if removed", async () => {
    await using temp = await tempDir("mcp-guard-shared-");
    const outputDirectory = temp.path;
    const save = (value: string) => retainMcpResult(value, { outputDirectory });
    const pending = Promise.all([save("first"), save("second")]);
    const history = createUiMessageHistory(outputDirectory);
    expect(history.append("prompts", "accepted")).toBeUndefined();
    const [{ resultRef: first }, { resultRef: second }] = await pending;
    assert.ok(
      first !== undefined && second !== undefined && history.messages.historyRef !== undefined,
    );
    expect(first).not.toBe(second);
    expect(dirname(first)).toBe(dirname(second));
    expect(dirname(history.messages.historyRef)).toBe(dirname(first));
    expect(await readdir(outputDirectory)).toEqual([expect.stringMatching(/^pi-mcp-output-/)]);
    expect((await stat(dirname(first))).mode & 0o777).toBe(0o700);
    expect((await stat(first)).mode & 0o777).toBe(0o600);

    await rm(dirname(first), { recursive: true });
    const [{ resultRef: third }, { resultRef: fourth }] = await Promise.all([
      save("third"),
      save("fourth"),
    ]);
    assert.ok(third !== undefined && fourth !== undefined);
    expect(dirname(third)).not.toBe(dirname(first));
    expect(dirname(fourth)).toBe(dirname(third));
    expect(await readFile(third, "utf8")).toBe('"third"');
    expect(await readFile(fourth, "utf8")).toBe('"fourth"');
    expect(await readdir(outputDirectory)).toHaveLength(1);

    await rm(dirname(third), { recursive: true });
    const newHistory = createUiMessageHistory(outputDirectory);
    expect(newHistory.append("prompts", "new history")).toBeUndefined();
    assert.ok(newHistory.messages.historyRef !== undefined);
    expect(dirname(newHistory.messages.historyRef)).not.toBe(dirname(third));
    const next = await save("after history");
    assert.ok(next.resultRef !== undefined);
    expect(dirname(next.resultRef)).toBe(dirname(newHistory.messages.historyRef));
  });

  it("sweeps only stale empty directories on the first default directory use", async () => {
    await using temp = await tempDir("mcp-guard-sweep-");
    const root = temp.path;
    const stale = join(root, "pi-mcp-output-stale");
    const recent = join(root, "pi-mcp-output-recent");
    const occupied = join(root, "pi-mcp-output-occupied");
    const ownFile = join(occupied, "output-abc.txt");
    vi.stubEnv("TMPDIR", root);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    await Promise.all([mkdir(stale), mkdir(recent), mkdir(occupied)]);
    await writeFile(ownFile, "still retained");
    const old = new Date(Date.now() - 3_600_001);
    await Promise.all([utimes(stale, old, old), utimes(occupied, old, old)]);

    const custom = await retainMcpResult("custom", { outputDirectory: root });
    assert.ok(custom.resultRef !== undefined);
    expect((await stat(stale)).isDirectory()).toBe(true);

    const saved = await retainMcpResult("default");
    assert.ok(saved.resultRef !== undefined);
    await vi.waitFor(async () => {
      await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
    });
    expect((await stat(recent)).isDirectory()).toBe(true);
    expect(await readFile(ownFile, "utf8")).toBe("still retained");
    expect(dirname(saved.resultRef)).toBe(dirname(custom.resultRef));
    expect(await readFile(saved.resultRef, "utf8")).toBe('"default"');
  });
});

describe("guardMcpOutput", () => {
  it("includes readback notices in the output budget and returned byte count", async () => {
    await using temp = await tempDir("mcp-guard-budget-");
    const outputDirectory = temp.path;
    const text = "x".repeat(3000);
    const guarded = await guardMcpOutput([{ type: "text", text }], {
      outputDirectory,
      maxBytes: 1024,
      rawMcpResult: { content: [{ type: "text", text }], structuredContent: { ok: true } },
    });
    const returned = guarded.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    expect(Buffer.byteLength(returned)).toBeLessThanOrEqual(1024);
    expect(guarded.outputGuard?.returnedBytes).toBe(Buffer.byteLength(returned));
    expect(returned).toContain(guarded.resultRef);
  });

  it("leaves small and borderline responses untruncated and footer-free", async () => {
    await using temp = await tempDir("mcp-guard-small-");
    const outputDirectory = temp.path;
    const rawMcpResult = {
      content: [{ type: "text", text: "small result" }],
      isError: false,
      structuredContent: { ok: true },
    };
    const small = await guardMcpOutput([{ type: "text", text: "small result" }], {
      outputDirectory,
      rawMcpResult,
    });
    expect(small.content).toEqual([{ type: "text", text: "small result" }]);
    expect(small.resultRef).toEqual(expect.any(String));
    expect(small.outputGuard).toBeUndefined();
    expect(small.mcpResult).toBe(rawMcpResult);

    const maxBytes = 4096;
    const borderlineText = "a".repeat(maxBytes - 100);
    const borderline = await guardMcpOutput([{ type: "text", text: borderlineText }], {
      outputDirectory,
      maxBytes,
      rawMcpResult: {
        content: [{ type: "text", text: borderlineText }],
        structuredContent: { ok: true },
      },
    });
    expect(borderline.outputGuard).toBeUndefined();
    expect(borderline.content).toEqual([{ type: "text", text: borderlineText }]);
    expect(borderline.resultRef).toEqual(expect.any(String));

    const withoutRaw = await guardMcpOutput([{ type: "text", text: "x" }], {});
    expect(withoutRaw.mcpResult).toBeUndefined();
  });

  it.each(["vendor-field", "retained-oversized", "malformed-envelope"] as const)(
    "emits an inline result reference for untruncated %s responses",
    async (kind) => {
      await using temp = await tempDir("mcp-guard-vendor-");
      const outputDirectory = temp.path;
      const rawMcpResult =
        kind === "malformed-envelope"
          ? "malformed-envelope"
          : { content: [{ type: "text", text: "done" }], vendorField: { cursor: "abc" } };
      const retained =
        kind === "retained-oversized"
          ? await retainMcpResult(rawMcpResult, { outputDirectory, detailsMaxBytes: 1 })
          : undefined;
      const guarded = await guardMcpOutput([{ type: "text", text: "done" }], {
        outputDirectory,
        ...(retained === undefined ? { rawMcpResult } : { retainedMcpResult: retained }),
      });

      expect(guarded.outputGuard).toBeUndefined();
      assert.ok(typeof guarded.resultRef === "string");
      expect(guarded.content).toHaveLength(2);
      const notice = guarded.content[1];
      assert.ok(notice?.type === "text");
      expect(notice.text).toContain("[MCP result saved:");
      expect(notice.text).toContain(retained?.resultRef ?? guarded.resultRef);
    },
  );

  it.each([true, false])(
    "keeps the save-failure notice inline when retaining an untruncated response fails (enabled=%s)",
    async (enabled) => {
      await using temp = await tempDir("mcp-guard-write-err-");
      const blockingFile = join(temp.path, "not-a-directory");
      await writeFile(blockingFile, "occupied", "utf8");
      const guarded = await guardMcpOutput([{ type: "text", text: "small result" }], {
        enabled,
        outputDirectory: blockingFile,
        rawMcpResult: {
          content: [{ type: "text", text: "small result" }],
          structuredContent: { ok: true },
        },
      });
      expect(guarded.outputGuard).toBeUndefined();
      expect(guarded.resultRef).toBeUndefined();
      assert.ok(typeof guarded.resultWriteError === "string" && guarded.resultWriteError !== "");
      expect(guarded.content).toHaveLength(2);
      const notice = guarded.content[1];
      assert.ok(notice?.type === "text");
      expect(notice.text).toContain("[MCP result could not be saved:");
      expect(notice.text).toContain(guarded.resultWriteError);
    },
  );

  it("pairs unsupported and empty image placeholders with the retained reference and readback", async () => {
    await using temp = await tempDir("mcp-guard-image-ref-");
    const outputDirectory = temp.path;
    const tiff = {
      type: "image" as const,
      mimeType: "image/tiff",
      data: Buffer.from([1, 2, 3]).toString("base64"),
    };
    const empty = { type: "image" as const, mimeType: "image/png", data: "" };
    const rawMcpResult = { content: [tiff, empty] };
    const retained = await retainMcpResult(rawMcpResult, { outputDirectory });
    assert.ok(typeof retained.resultRef === "string" && retained.resultRef !== "");
    const guarded = await guardMcpOutput([tiff, empty], {
      outputDirectory,
      retainedMcpResult: retained,
    });

    expect(guarded.outputGuard).toBeUndefined();
    expect(guarded.content.slice(0, 2)).toEqual([
      { type: "text", text: "[Image not rendered: image/tiff]" },
      { type: "text", text: "[Image not rendered: empty image data (image/png)]" },
    ]);
    expect(guarded.content).toHaveLength(3);
    const reference = guarded.content[2];
    assert.ok(reference?.type === "text");
    expect(reference.text).toContain("[MCP result saved:");
    expect(reference.text).toContain(retained.resultRef);
    expect(JSON.stringify(guarded.content)).not.toContain(tiff.data);

    const files = (await readdir(outputDirectory, { recursive: true })).filter((name) =>
      name.endsWith(".txt"),
    );
    expect(files).toHaveLength(1);
    expect(JSON.parse(await readFile(retained.resultRef, "utf8"))).toEqual(rawMcpResult);
    const readback = await readMcpResult(
      { ref: retained.resultRef, path: "/content/0/data" },
      { outputDirectory },
    );
    expect("isError" in readback).toBe(false);
    expect(readback.content).toEqual([{ type: "text", text: tiff.data }]);
  });

  it("keeps the neutral image placeholder without a retained result or on retention failure", async () => {
    await using temp = await tempDir("mcp-guard-image-write-err-");
    const blockingFile = join(temp.path, "not-a-directory");
    await writeFile(blockingFile, "occupied", "utf8");
    const tiff = {
      type: "image" as const,
      mimeType: "image/tiff",
      data: Buffer.from([1, 2, 3]).toString("base64"),
    };

    const withoutRaw = await guardMcpOutput([tiff]);
    expect(withoutRaw.content).toEqual([
      { type: "text", text: "[Image not rendered: image/tiff]" },
    ]);
    expect(withoutRaw.resultRef).toBeUndefined();
    expect(withoutRaw.resultWriteError).toBeUndefined();

    const failed = await guardMcpOutput([tiff], {
      outputDirectory: blockingFile,
      rawMcpResult: { content: [tiff] },
    });
    expect(failed.outputGuard).toBeUndefined();
    expect(failed.resultRef).toBeUndefined();
    assert.ok(typeof failed.resultWriteError === "string" && failed.resultWriteError !== "");
    expect(failed.content[0]).toEqual({ type: "text", text: "[Image not rendered: image/tiff]" });
    const notice = failed.content[1];
    assert.ok(notice?.type === "text");
    expect(notice.text).toContain("[MCP result could not be saved:");
    expect(notice.text).toContain(failed.resultWriteError);
    expect(JSON.stringify(failed.content)).not.toContain(tiff.data);
  });

  it("checks the original MIME charset before decoding SVG images as UTF-8 text", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>';
    const guarded = await guardMcpOutput([
      {
        type: "image",
        mimeType: "image/svg+xml; charset=utf-16",
        data: Buffer.from(svg, "utf16le").toString("base64"),
      },
      {
        type: "image",
        mimeType: "image/svg+xml; charset=utf-8",
        data: Buffer.from(svg, "utf8").toString("base64"),
      },
    ]);

    expect(guarded.content).toEqual([
      { type: "text", text: "[Image not rendered: image/svg+xml]" },
      { type: "text", text: svg },
    ]);
  });

  it("bounds duplicated payload metadata when the guard is active without changing disabled output", async () => {
    await using temp = await tempDir("mcp-guard-payload-meta-");
    const outputDirectory = temp.path;
    const bytes = Buffer.from([1, 2, 3]);
    const longUri = `https://example.test/objects/${"a".repeat(8500)}.bin`;
    const rawMcpResult = {
      contents: [
        {
          uri: longUri,
          mimeType: "application/octet-stream",
          blob: bytes.toString("base64"),
        },
      ],
    };
    expect(Buffer.byteLength(JSON.stringify(rawMcpResult), "utf8")).toBeLessThan(16 * 1024);

    const active = await retainMcpResult(rawMcpResult, { outputDirectory });
    assert.ok(typeof active.resultRef === "string");
    expect(Buffer.byteLength(JSON.stringify(active), "utf8")).toBeLessThan(16 * 1024);
    const [activeFile] = active.payloadFiles ?? [];
    assert.ok(activeFile !== undefined && typeof activeFile.path === "string");
    expect(activeFile).toMatchObject({ uriOmitted: true, mimeType: "application/octet-stream" });
    expect(activeFile.uri).not.toBe(longUri);
    expect(await readFile(activeFile.path)).toEqual(bytes);
    expect(
      (await readMcpResult({ ref: active.resultRef, path: "/contents/0/uri" }, { outputDirectory }))
        .content,
    ).toEqual([{ type: "text", text: longUri }]);

    const disabled = await retainMcpResult(rawMcpResult, { outputDirectory, enabled: false });
    assert.ok(typeof disabled.resultRef === "string");
    const [disabledFile] = disabled.payloadFiles ?? [];
    assert.ok(disabledFile !== undefined && typeof disabledFile.path === "string");
    expect(disabledFile).toMatchObject({ uri: longUri, mimeType: "application/octet-stream" });
    expect(disabledFile).not.toHaveProperty("uriOmitted");
    expect(await readFile(disabledFile.path)).toEqual(bytes);
    expect(
      (
        await readMcpResult(
          { ref: disabled.resultRef, path: "/contents/0/uri" },
          { outputDirectory },
        )
      ).content,
    ).toEqual([{ type: "text", text: longUri }]);
  });

  it("applies emptyTextFallback, prefix, and suffix across small, image-only, and spilled outputs", async () => {
    await using temp = await tempDir("mcp-guard-affixes-");
    const outputDirectory = temp.path;
    const small = await guardMcpOutput([{ type: "text", text: "server failed" }], {
      prefix: "Error: ",
      suffix: "\n\nExpected parameters:\n{}",
    });
    expect(small.content).toEqual([
      { type: "text", text: "Error: server failed\n\nExpected parameters:\n{}" },
    ]);

    const emptyText = await guardMcpOutput([{ type: "text", text: "" }], {
      prefix: "Error: ",
      emptyTextFallback: "Tool execution failed",
    });
    expect(emptyText.content).toEqual([{ type: "text", text: "Error: Tool execution failed" }]);

    const image = { type: "image" as const, data: "abc", mimeType: "image/png" };
    const imageOnly = await guardMcpOutput([image], {
      prefix: "Error: ",
      emptyTextFallback: "Tool execution failed",
    });
    expect(imageOnly.content).toEqual([
      { type: "text", text: "Error: Tool execution failed" },
      image,
    ]);

    const spilled = await guardMcpOutput([{ type: "text", text: "body" }], {
      outputDirectory,
      prefix: "Error: ",
      suffix: "\n\nExpected parameters:\n{}",
      maxBytes: 10,
      maxLines: 2,
    });
    assert.ok(typeof spilled.outputGuard?.fullOutputPath === "string");
    expect(spilled.resultRef).toBeUndefined();
    expect(basename(spilled.outputGuard.fullOutputPath)).toMatch(/^output-[a-f0-9]+\.txt$/);
    expect(await readFile(spilled.outputGuard.fullOutputPath, "utf8")).toBe(
      "Error: body\n\nExpected parameters:\n{}",
    );
  });

  it("truncates large text into one compact retained artifact and summarizes details only above detailsMaxBytes", async () => {
    await using temp = await tempDir("mcp-guard-single-spill-");
    const outputDirectory = temp.path;
    const text = Array.from({ length: 20 }, (_, i) => `line-${i} ${"x".repeat(40)}`).join("\n");
    const rawMcpResult = {
      content: [{ type: "text", text }],
      isError: false,
      structuredContent: { rows: [text] },
    };
    const guarded = await guardMcpOutput([{ type: "text", text }], {
      outputDirectory,
      maxBytes: 300,
      maxLines: 8,
      detailsMaxBytes: 200,
      rawMcpResult,
    });

    expect(guarded.outputGuard).toMatchObject({ truncated: true, originalLines: 20 });
    expect(guarded.outputGuard?.fullOutputPath).toBeUndefined();
    expect(guarded.content).toHaveLength(1);
    assert.ok(typeof guarded.resultRef === "string");
    const first = guarded.content[0];
    assert.ok(first?.type === "text");
    expect(first.text).toContain("MCP text output truncated");
    expect(first.text).toContain(guarded.resultRef);
    expect(first.text).toContain("read-result");
    expect(first.text).not.toContain("Full text saved to:");
    expect(first.text).not.toContain("line-19");

    const files = (await readdir(outputDirectory, { recursive: true })).filter((name) =>
      name.endsWith(".txt"),
    );
    expect(files).toHaveLength(1);
    const compact = JSON.stringify(rawMcpResult);
    const saved = await readFile(guarded.resultRef, "utf8");
    expect(saved).toBe(compact);
    expect(saved).not.toContain("\n");

    const summary = z
      .looseObject({ fullResultPath: z.string(), rawResultBytes: z.number() })
      .parse(guarded.mcpResult);
    expect(summary).toMatchObject({
      omitted: true,
      isError: false,
      contentBlocks: 1,
      fullResultPath: guarded.resultRef,
      rawResultBytes: Buffer.byteLength(compact, "utf8"),
      structuredContentSummary: { omitted: true },
    });
    expect(summary).not.toHaveProperty("structuredContent");
    expect(JSON.stringify(summary)).not.toContain("line-19");

    const smallStructured = {
      content: [{ type: "text", text: "ok" }],
      isError: false,
      structuredContent: { rows: "y".repeat(500) },
    };
    const kept = await guardMcpOutput([{ type: "text", text: "ok" }], {
      outputDirectory,
      detailsMaxBytes: 5000,
      rawMcpResult: smallStructured,
    });
    expect(kept.mcpResult).toBe(smallStructured);
  });

  it("passes image blocks through untouched for both small and truncated text outputs", async () => {
    await using temp = await tempDir("mcp-guard-images-");
    const outputDirectory = temp.path;
    const largeImage = { type: "image" as const, data: "A".repeat(100_000), mimeType: "image/png" };
    const untouched = await guardMcpOutput([largeImage, { type: "text", text: "caption" }], {
      outputDirectory,
      maxBytes: 1000,
      maxLines: 10,
    });
    expect(untouched.outputGuard).toBeUndefined();
    expect(untouched.content).toEqual([largeImage, { type: "text", text: "caption" }]);

    const text = Array.from({ length: 50 }, (_, i) => `row-${i}`).join("\n");
    const image = { type: "image" as const, data: "abc", mimeType: "image/png" };
    const truncated = await guardMcpOutput([{ type: "text", text }, image], {
      outputDirectory,
      maxBytes: 250,
      maxLines: 5,
    });
    expect(truncated.outputGuard).toMatchObject({ truncated: true, imageBlocksPassedThrough: 1 });
    expect(truncated.content).toHaveLength(2);
    expect(truncated.content[0]?.type).toBe("text");
    expect(truncated.content[1]).toEqual(image);
    assert.ok(typeof truncated.outputGuard?.fullOutputPath === "string");
    expect(await readFile(truncated.outputGuard.fullOutputPath, "utf8")).toBe(text);
  });

  it("truncates on line count alone", async () => {
    await using temp = await tempDir("mcp-guard-lines-");
    const outputDirectory = temp.path;
    const text = Array.from({ length: 30 }, (_, i) => `entry-${i}`).join("\n");
    const guarded = await guardMcpOutput([{ type: "text", text }], {
      outputDirectory,
      maxBytes: 10_000,
      maxLines: 10,
    });
    expect(guarded.outputGuard).toMatchObject({ truncated: true, originalLines: 30 });
    const first = guarded.content[0];
    assert.ok(first?.type === "text");
    expect(first.text).toContain("entry-0");
    expect(first.text).not.toContain("entry-29");
  });

  it.each(["", "OK\n"])("keeps a byte-bounded single-line head after prefix %j", async (prefix) => {
    await using temp = await tempDir("mcp-guard-single-line-");
    const outputDirectory = temp.path;
    const text = prefix + JSON.stringify({ a: "x".repeat(20_000) });
    const guarded = await guardMcpOutput([{ type: "text", text }], {
      outputDirectory,
      maxBytes: 1024,
      rawMcpResult: { content: [{ type: "text", text }] },
    });
    const first = guarded.content[0];
    assert.ok(first?.type === "text");
    expect(first.text.startsWith(`${prefix}{"a":"xxx`)).toBe(true);
    expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(1024);
  });

  it("cuts a single-line head on a UTF-8 character boundary", async () => {
    await using temp = await tempDir("mcp-guard-single-line-utf8-");
    const outputDirectory = temp.path;
    const text = "€".repeat(5_000);
    const guarded = await guardMcpOutput([{ type: "text", text }], {
      outputDirectory,
      maxBytes: 1024,
      rawMcpResult: { content: [{ type: "text", text }] },
    });
    const first = guarded.content[0];
    assert.ok(first?.type === "text");
    expect(first.text).not.toContain("\uFFFD");
    expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(1024);
    expect(guarded.outputGuard?.returnedBytes).toBeLessThanOrEqual(1024);
  });

  it("can be disabled to return raw output, raw details, and affixes", async () => {
    await using temp = await tempDir("mcp-guard-disabled-");
    const outputDirectory = temp.path;
    const text = "x".repeat(1000);
    const rawMcpResult = { content: [{ type: "text", text }], isError: false };
    const guarded = await guardMcpOutput([{ type: "text", text }], {
      outputDirectory,
      enabled: false,
      maxBytes: 10,
      maxLines: 1,
      rawMcpResult,
    });
    expect(guarded.content).toEqual([{ type: "text", text }]);
    expect(guarded.outputGuard).toBeUndefined();
    expect(guarded.mcpResult).toBe(rawMcpResult);

    const withPrefix = await guardMcpOutput([{ type: "text", text: "body" }], {
      outputDirectory,
      enabled: false,
      prefix: "Error: ",
      rawMcpResult,
    });
    expect(withPrefix.content).toEqual([{ type: "text", text: "Error: body" }]);
  });
});

describe("resolveMcpOutputGuardOptions", () => {
  it("resolves defaults, settings overrides, and the MCP_OUTPUT_GUARD env kill switch", () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("MCP_OUTPUT_GUARD", undefined);
    expect(resolveMcpOutputGuardOptions()).toEqual({
      enabled: true,
      maxBytes: 50 * 1024,
      maxLines: 2000,
      detailsMaxBytes: 16 * 1024,
    });
    expect(resolveMcpOutputGuardOptions({ outputGuard: false }).enabled).toBe(false);
    expect(resolveMcpOutputGuardOptions({ outputGuard: true }).enabled).toBe(true);
    expect(
      resolveMcpOutputGuardOptions({ outputGuard: { maxBytes: 1234, maxLines: 50 } }),
    ).toMatchObject({
      enabled: true,
      maxBytes: 1234,
      maxLines: 50,
      detailsMaxBytes: 16 * 1024,
    });

    vi.stubEnv("MCP_OUTPUT_GUARD", "0");
    expect(resolveMcpOutputGuardOptions({ outputGuard: true }).enabled).toBe(false);
    vi.stubEnv("MCP_OUTPUT_GUARD", "1");
    expect(resolveMcpOutputGuardOptions({ outputGuard: false }).enabled).toBe(true);
  });
});

describe("output values, previews, summaries, and script normalization", () => {
  it("guards utf8Head, utf8CodePointBytes, and sliceWholeCodePoints on boundaries", () => {
    expect(utf8Head("hello world", 0)).toBe("");
    expect(utf8Head("hello world", -50)).toBe("");
    expect(utf8Head("a😀b", 2)).toBe("a");
    expect(utf8Head("a😀b", 5)).toBe("a😀");

    const samples = [
      0x00, 0x0a, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xd800, 0xffff, 0x10000, 0x1f600, 0x10ffff,
    ];
    for (const codePoint of samples) {
      const char =
        codePoint >= 0xd800 && codePoint <= 0xdfff
          ? String.fromCharCode(codePoint)
          : String.fromCodePoint(codePoint);
      expect(utf8CodePointBytes(codePoint)).toBe(Buffer.byteLength(char, "utf8"));
    }

    expect(sliceWholeCodePoints("a😀b", 0)).toBe("");
    expect(sliceWholeCodePoints("a😀b", -3)).toBe("");
    expect(sliceWholeCodePoints("a😀b", 1)).toBe("a");
    expect(sliceWholeCodePoints("a😀b", 2)).toBe("a");
    expect(sliceWholeCodePoints("a😀b", 3)).toBe("a😀");
    expect(sliceWholeCodePoints("a😀b", 4)).toBe("a😀b");
    expect(sliceWholeCodePoints("😀", 1)).toBe("");
  });

  it("handles cycles without throwing while preserving shared DAG references in JSON round-trip checks", () => {
    const cyclicObj: Record<string, unknown> = { ok: true };
    cyclicObj["self"] = cyclicObj;
    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    const shared = { nested: [1, "two", true, null] };
    const sparse: unknown[] = [];
    sparse[0] = 1;
    sparse[2] = 3;

    expect(roundTripsThroughJson(cyclicObj)).toBe(false);
    expect(roundTripsThroughJson(cyclicArr)).toBe(false);
    expect(roundTripsThroughJson({ a: shared, b: shared, list: [shared, shared] })).toBe(true);
    expect(roundTripsThroughJson({ toJSON: "data" })).toBe(true);
    expect(roundTripsThroughJson({ toJSON: () => 1 })).toBe(false);
    expect(roundTripsThroughJson(new Date("2026-01-01T00:00:00.000Z"))).toBe(false);
    expect(roundTripsThroughJson(new Map([["k", "v"]]))).toBe(false);
    expect(roundTripsThroughJson(new Set([1]))).toBe(false);
    expect(roundTripsThroughJson(/abc/)).toBe(false);
    expect(roundTripsThroughJson(sparse)).toBe(false);
  });

  it("normalizes non-JSON structuredContent through JSON and omits cyclic payloads instead of overflowing", () => {
    class CustomJson {
      toJSON() {
        return { custom: "serialized" };
      }
    }
    const sparse: unknown[] = [];
    sparse[0] = 1;
    sparse[2] = 3;
    const shared = { count: 7 };
    const wrapped = withMcpScriptOutput({
      content: [{ type: "text", text: "ok" }],
      details: {
        mcpResult: {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            when: new Date("2026-05-01T12:00:00.000Z"),
            map: new Map([["a", 1]]),
            set: new Set([1]),
            regex: /foo/,
            custom: new CustomJson(),
            callableToJson: { toJSON: () => 1 },
            literalToJson: { toJSON: "data" },
            sparse,
            sharedA: shared,
            sharedB: shared,
          },
        },
      },
    });
    expect(wrapped.structuredContent).toEqual({
      mcpResult: {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          when: "2026-05-01T12:00:00.000Z",
          map: {},
          set: {},
          regex: {},
          custom: { custom: "serialized" },
          callableToJson: 1,
          literalToJson: { toJSON: "data" },
          sparse: [1, null, 3],
          sharedA: { count: 7 },
          sharedB: { count: 7 },
        },
      },
      mcpAdapter: { omitted: false },
    });

    const cyclic: Record<string, unknown> = { ok: true };
    cyclic["self"] = cyclic;
    const cyclicBase = {
      content: [{ type: "text" as const, text: "cycle" }],
      details: {
        mcpResult: {
          content: [{ type: "text", text: "cycle" }],
          structuredContent: cyclic,
        },
      },
    };
    expect(withMcpScriptOutput(cyclicBase).structuredContent).toEqual({
      mcpAdapter: { omitted: true },
    });
    const cyclicNative = nativeMcpResult(cyclicBase);
    expect(cyclicNative.isError).toBe(true);
    expect("structuredContent" in cyclicNative).toBe(false);
  });

  it("truncates oversized image mimeTypes and extra keys safely in summaries", () => {
    const longMime = `image/${"x".repeat(112)}😀tail`;
    const longExtraKey = `${"k".repeat(118)}😀suffix`;
    const textBody = "line1\nline2 😀";
    const resourceBody = "res1\nres2\nres3";
    const summary = summarizeMcpResult(
      {
        content: [
          { type: "text", text: textBody },
          { type: "image", mimeType: longMime, data: "AQID" },
          { type: "image", mimeType: 42, data: "AQID" },
          { type: "resource", resource: { uri: "file:///a", text: resourceBody } },
        ],
        [longExtraKey]: "value",
      },
      512,
      { path: "/tmp/out.txt" },
    );

    expect(summary.contentSummary[0]).toEqual({
      type: "text",
      bytes: Buffer.byteLength(textBody, "utf8"),
      lines: 2,
      textOmitted: true,
    });
    const imageSummary = summary.contentSummary[1];
    assert.ok(imageSummary !== undefined && typeof imageSummary["mimeType"] === "string");
    expect(imageSummary["mimeType"]).toBe(`image/${"x".repeat(112)}…`);
    expect(imageSummary["mimeType"].length).toBeLessThanOrEqual(120);
    expect(summary.contentSummary[2]).toMatchObject({ type: "image", mimeType: undefined });
    expect(summary.contentSummary[3]).toMatchObject({
      type: "resource",
      bytes: Buffer.byteLength(resourceBody, "utf8"),
      lines: 3,
      textOmitted: true,
    });
    expect(summary.extraFields?.[0]?.["key"]).toBe(`${"k".repeat(118)}…`);
  });
});
