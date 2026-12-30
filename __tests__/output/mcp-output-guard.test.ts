import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createUiMessageHistory } from "../../ui-message-history.ts";
import {
  guardMcpOutput,
  readMcpResult,
  resolveMcpOutputGuardOptions,
  retainMcpResult,
  saveMcpOutputStream,
} from "../../mcp-output-guard.ts";
import { utf8CodePointBytes, utf8Head } from "../../mcp-output-preview.ts";
import { summarizeMcpResult } from "../../mcp-output-summary.ts";
import { roundTripsThroughJson, sliceWholeCodePoints } from "../../mcp-output-values.ts";
import { nativeMcpResult, withMcpScriptOutput } from "../../mcp-script-output.ts";

describe("retained output directory", () => {
  it("shares one private directory across concurrent artifacts and history, then recovers if removed", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-guard-shared-"));
    const save = (value: string) => retainMcpResult(value, { outputDirectory });
    try {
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
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("sweeps only stale empty directories on the first default directory use", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-guard-sweep-"));
    const stale = join(root, "pi-mcp-output-stale");
    const recent = join(root, "pi-mcp-output-recent");
    const occupied = join(root, "pi-mcp-output-occupied");
    const ownFile = join(occupied, "output-abc.txt");
    vi.stubEnv("TMPDIR", root);
    try {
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
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("guardMcpOutput", () => {
  it("includes readback notices in the output budget and returned byte count", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-guard-budget-"));
    try {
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
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("leaves small MCP output unchanged and keeps the raw result in details", async () => {
    const rawMcpResult = {
      content: [{ type: "text", text: "small result" }],
      isError: false,
      structuredContent: { ok: true },
    };
    const guarded = await guardMcpOutput([{ type: "text", text: "small result" }], {
      rawMcpResult,
    });

    expect(guarded.content).toEqual([{ type: "text", text: "small result" }]);
    assert.ok(typeof guarded.resultRef === "string");
    expect(guarded.outputGuard).toBeUndefined();
    expect(guarded.mcpResult).toBe(rawMcpResult);
  });

  it("keeps borderline maxBytes - 100 responses with structuredContent untruncated and footer-free", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-guard-borderline-"));
    try {
      const maxBytes = 4096;
      const text = "a".repeat(maxBytes - 100);
      const guarded = await guardMcpOutput([{ type: "text", text }], {
        outputDirectory,
        maxBytes,
        rawMcpResult: { content: [{ type: "text", text }], structuredContent: { ok: true } },
      });

      expect(guarded.outputGuard).toBeUndefined();
      expect(guarded.content).toEqual([{ type: "text", text }]);
      expect(guarded.resultRef).toEqual(expect.any(String));
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("still emits an inline result reference for untruncated responses with extra top-level fields", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-guard-vendor-"));
    try {
      const rawMcpResult = {
        content: [{ type: "text", text: "done" }],
        vendorField: { cursor: "abc" },
      };
      const guarded = await guardMcpOutput([{ type: "text", text: "done" }], {
        outputDirectory,
        rawMcpResult,
      });

      expect(guarded.outputGuard).toBeUndefined();
      assert.ok(typeof guarded.resultRef === "string");
      expect(guarded.content).toHaveLength(2);
      const notice = guarded.content[1];
      assert.ok(notice?.type === "text");
      expect(notice.text).toContain("[MCP result saved:");
      expect(notice.text).toContain(guarded.resultRef);

      const retained = await retainMcpResult(rawMcpResult, { outputDirectory, detailsMaxBytes: 1 });
      const viaRetained = await guardMcpOutput([{ type: "text", text: "done" }], {
        outputDirectory,
        retainedMcpResult: retained,
      });
      expect(viaRetained.outputGuard).toBeUndefined();
      expect(viaRetained.content).toHaveLength(2);
      const retainedNotice = viaRetained.content[1];
      assert.ok(retainedNotice?.type === "text");
      expect(retainedNotice.text).toContain(retained.resultRef);

      const malformed = await guardMcpOutput([{ type: "text", text: "raw" }], {
        outputDirectory,
        rawMcpResult: "malformed-envelope",
      });
      expect(malformed.outputGuard).toBeUndefined();
      assert.ok(typeof malformed.resultRef === "string");
      expect(malformed.content).toHaveLength(2);
      const malformedNotice = malformed.content[1];
      assert.ok(malformedNotice?.type === "text");
      expect(malformedNotice.text).toContain(malformed.resultRef);
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("keeps the save-failure notice inline when retaining an untruncated response fails", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "mcp-guard-write-err-"));
    try {
      const blockingFile = join(tempDir, "not-a-directory");
      await writeFile(blockingFile, "occupied", "utf8");
      const rawMcpResult = {
        content: [{ type: "text", text: "small result" }],
        structuredContent: { ok: true },
      };

      for (const enabled of [true, false]) {
        const guarded = await guardMcpOutput([{ type: "text", text: "small result" }], {
          enabled,
          outputDirectory: blockingFile,
          rawMcpResult,
        });
        expect(guarded.outputGuard).toBeUndefined();
        expect(guarded.resultRef).toBeUndefined();
        assert.ok(typeof guarded.resultWriteError === "string" && guarded.resultWriteError !== "");
        expect(guarded.content).toHaveLength(2);
        const notice = guarded.content[1];
        assert.ok(notice?.type === "text");
        expect(notice.text).toContain("[MCP result could not be saved:");
        expect(notice.text).toContain(guarded.resultWriteError);
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("pairs unsupported and empty image placeholders with the retained reference and readback", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-guard-image-ref-"));
    try {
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
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("keeps the neutral image placeholder with retention failures and without a retained result", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "mcp-guard-image-write-err-"));
    try {
      const blockingFile = join(tempDir, "not-a-directory");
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
      expect(failed.content).toHaveLength(2);
      expect(failed.content[0]).toEqual({ type: "text", text: "[Image not rendered: image/tiff]" });
      const notice = failed.content[1];
      assert.ok(notice?.type === "text");
      expect(notice.text).toContain("[MCP result could not be saved:");
      expect(notice.text).toContain(failed.resultWriteError);
      expect(JSON.stringify(failed.content)).not.toContain(tiff.data);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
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
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-guard-payload-meta-"));
    try {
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
      assert.ok(activeFile !== undefined);
      expect(activeFile).toMatchObject({
        uriOmitted: true,
        mimeType: "application/octet-stream",
      });
      expect(activeFile.uri).not.toBe(longUri);
      assert.ok(typeof activeFile.path === "string");
      expect(await readFile(activeFile.path)).toEqual(bytes);
      const activeReadback = await readMcpResult(
        { ref: active.resultRef, path: "/contents/0/uri" },
        { outputDirectory },
      );
      expect("isError" in activeReadback).toBe(false);
      expect(activeReadback.content).toEqual([{ type: "text", text: longUri }]);

      const disabled = await retainMcpResult(rawMcpResult, { outputDirectory, enabled: false });
      assert.ok(typeof disabled.resultRef === "string");
      const [disabledFile] = disabled.payloadFiles ?? [];
      assert.ok(disabledFile !== undefined);
      expect(disabledFile).toMatchObject({
        uri: longUri,
        mimeType: "application/octet-stream",
      });
      expect(disabledFile).not.toHaveProperty("uriOmitted");
      assert.ok(typeof disabledFile.path === "string");
      expect(await readFile(disabledFile.path)).toEqual(bytes);
      const disabledReadback = await readMcpResult(
        { ref: disabled.resultRef, path: "/contents/0/uri" },
        { outputDirectory },
      );
      expect("isError" in disabledReadback).toBe(false);
      expect(disabledReadback.content).toEqual([{ type: "text", text: longUri }]);
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("merges prefixes and suffixes into small text output", async () => {
    const guarded = await guardMcpOutput([{ type: "text", text: "server failed" }], {
      prefix: "Error: ",
      suffix: "\n\nExpected parameters:\n{}",
    });

    expect(guarded.content).toEqual([
      { type: "text", text: "Error: server failed\n\nExpected parameters:\n{}" },
    ]);
  });

  it("uses the empty text fallback before applying affixes", async () => {
    const guarded = await guardMcpOutput([{ type: "text", text: "" }], {
      prefix: "Error: ",
      emptyTextFallback: "Tool execution failed",
    });

    expect(guarded.content).toEqual([{ type: "text", text: "Error: Tool execution failed" }]);

    const image = { type: "image" as const, data: "abc", mimeType: "image/png" };
    const withImage = await guardMcpOutput([image], {
      prefix: "Error: ",
      emptyTextFallback: "Tool execution failed",
    });

    expect(withImage.content).toEqual([
      { type: "text", text: "Error: Tool execution failed" },
      image,
    ]);
  });

  it("truncates large text output and reuses the single retained MCP result artifact", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-guard-single-spill-"));
    try {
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

      expect(guarded.outputGuard).toMatchObject({
        truncated: true,
        originalLines: 20,
      });
      expect(guarded.outputGuard?.fullOutputPath).toBeUndefined();
      expect(guarded.content).toHaveLength(1);
      assert.ok(typeof guarded.resultRef === "string");
      const first = guarded.content[0];
      assert.ok(first?.type === "text");
      const returnedText = first.text;
      expect(returnedText).toContain("MCP text output truncated");
      expect(returnedText).toContain(guarded.resultRef);
      expect(returnedText).toContain("read-result");
      expect(returnedText).not.toContain("Full text saved to:");
      expect(returnedText).not.toContain("line-19");

      const files = (await readdir(outputDirectory, { recursive: true })).filter((name) =>
        name.endsWith(".txt"),
      );
      expect(files).toHaveLength(1);
      expect(JSON.parse(await readFile(guarded.resultRef, "utf8"))).toEqual(rawMcpResult);

      const summary = z.looseObject({ fullResultPath: z.string() }).parse(guarded.mcpResult);
      expect(summary).toMatchObject({ omitted: true, isError: false, contentBlocks: 1 });
      expect(summary.fullResultPath).toBe(guarded.resultRef);
      expect(summary["structuredContentSummary"]).toMatchObject({ omitted: true });
      expect(summary).not.toHaveProperty("structuredContent");
      expect(JSON.stringify(summary)).not.toContain("line-19");
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("summarizes details.mcpResult only when it exceeds detailsMaxBytes", async () => {
    const rawMcpResult = {
      content: [{ type: "text", text: "ok" }],
      isError: false,
      structuredContent: { rows: "y".repeat(500) },
    };
    const kept = await guardMcpOutput([{ type: "text", text: "ok" }], {
      detailsMaxBytes: 5000,
      rawMcpResult,
    });
    expect(kept.mcpResult).toBe(rawMcpResult);

    const summarized = await guardMcpOutput([{ type: "text", text: "ok" }], {
      detailsMaxBytes: 100,
      rawMcpResult,
    });
    const summary = z.looseObject({ fullResultPath: z.string() }).parse(summarized.mcpResult);
    expect(summary["omitted"]).toBe(true);
    expect(summary.fullResultPath).toBeTruthy();
  });

  it("spills the oversized raw result as compact JSON and reports its compact byte size", async () => {
    const rawMcpResult = {
      content: [{ type: "text", text: "ok" }],
      isError: false,
      structuredContent: { rows: "z".repeat(500) },
    };
    const guarded = await guardMcpOutput([{ type: "text", text: "ok" }], {
      detailsMaxBytes: 50,
      rawMcpResult,
    });

    const summary = z
      .looseObject({ fullResultPath: z.string(), rawResultBytes: z.number() })
      .parse(guarded.mcpResult);
    expect(summary["omitted"]).toBe(true);
    expect(summary.fullResultPath).toBeTruthy();

    const compact = JSON.stringify(rawMcpResult);
    const saved = await readFile(summary.fullResultPath, "utf8");
    expect(saved).toBe(compact);
    expect(saved).not.toContain("\n");
    expect(summary.rawResultBytes).toBe(Buffer.byteLength(compact, "utf8"));
  });

  it("passes image blocks through untouched, even large ones", async () => {
    const image = { type: "image" as const, data: "A".repeat(100_000), mimeType: "image/png" };
    const guarded = await guardMcpOutput([image, { type: "text", text: "caption" }], {
      maxBytes: 1000,
      maxLines: 10,
    });

    expect(guarded.outputGuard).toBeUndefined();
    expect(guarded.content).toEqual([image, { type: "text", text: "caption" }]);
  });

  it("keeps image blocks when text output is truncated", async () => {
    const text = Array.from({ length: 50 }, (_, i) => `row-${i}`).join("\n");
    const image = { type: "image" as const, data: "abc", mimeType: "image/png" };
    const guarded = await guardMcpOutput([{ type: "text", text }, image], {
      maxBytes: 250,
      maxLines: 5,
    });

    expect(guarded.outputGuard).toMatchObject({ truncated: true, imageBlocksPassedThrough: 1 });
    expect(guarded.content).toHaveLength(2);
    expect(guarded.content[0]?.type).toBe("text");
    expect(guarded.content[1]).toEqual(image);

    assert.ok(typeof guarded.outputGuard?.fullOutputPath === "string");
    const saved = await readFile(guarded.outputGuard.fullOutputPath, "utf8");
    expect(saved).toBe(text);
  });

  it("truncates on line count alone", async () => {
    const text = Array.from({ length: 30 }, (_, i) => `entry-${i}`).join("\n");
    const guarded = await guardMcpOutput([{ type: "text", text }], {
      maxBytes: 10_000,
      maxLines: 10,
    });

    expect(guarded.outputGuard).toMatchObject({ truncated: true, originalLines: 30 });
    const first = guarded.content[0];
    assert.ok(first?.type === "text");
    const returnedText = first.text;
    expect(returnedText).toContain("entry-0");
    expect(returnedText).not.toContain("entry-29");
  });

  it.each(["", "OK\n"])("keeps a byte-bounded head after prefix %j", async (prefix) => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-guard-single-line-"));
    try {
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
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("cuts the single-line head on a character boundary", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-guard-single-line-utf8-"));
    try {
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
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("keeps prefixes and suffixes inside the saved full output", async () => {
    const guarded = await guardMcpOutput([{ type: "text", text: "body" }], {
      prefix: "Error: ",
      suffix: "\n\nExpected parameters:\n{}",
      maxBytes: 10,
      maxLines: 2,
    });

    expect(guarded.outputGuard?.fullOutputPath).toBeTruthy();
    assert.ok(typeof guarded.outputGuard?.fullOutputPath === "string");
    const saved = await readFile(guarded.outputGuard.fullOutputPath, "utf8");
    expect(saved).toBe("Error: body\n\nExpected parameters:\n{}");
  });

  it("can be disabled to return raw output and raw details", async () => {
    const text = "x".repeat(1000);
    const rawMcpResult = { content: [{ type: "text", text }], isError: false };
    const guarded = await guardMcpOutput([{ type: "text", text }], {
      enabled: false,
      maxBytes: 10,
      maxLines: 1,
      rawMcpResult,
    });

    expect(guarded.content).toEqual([{ type: "text", text }]);
    expect(guarded.outputGuard).toBeUndefined();
    expect(guarded.mcpResult).toBe(rawMcpResult);

    const withPrefix = await guardMcpOutput([{ type: "text", text: "body" }], {
      enabled: false,
      prefix: "Error: ",
      rawMcpResult,
    });

    expect(withPrefix.content).toEqual([{ type: "text", text: "Error: body" }]);
  });

  it("returns no mcpResult when rawMcpResult is not provided", async () => {
    const guarded = await guardMcpOutput([{ type: "text", text: "x" }], {});
    expect(guarded.mcpResult).toBeUndefined();
  });
});

describe("resolveMcpOutputGuardOptions", () => {
  it("defaults to enabled with standard limits", () => {
    expect(resolveMcpOutputGuardOptions()).toEqual({
      enabled: true,
      maxBytes: 50 * 1024,
      maxLines: 2000,
      detailsMaxBytes: 16 * 1024,
    });
  });

  it("supports boolean and object settings", () => {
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
  });

  it("honors the MCP_OUTPUT_GUARD env kill switch", () => {
    const previous = process.env["MCP_OUTPUT_GUARD"];
    try {
      process.env["MCP_OUTPUT_GUARD"] = "0";
      expect(resolveMcpOutputGuardOptions({ outputGuard: true }).enabled).toBe(false);
      process.env["MCP_OUTPUT_GUARD"] = "1";
      expect(resolveMcpOutputGuardOptions({ outputGuard: false }).enabled).toBe(true);
    } finally {
      if (previous === undefined) {
        delete process.env["MCP_OUTPUT_GUARD"];
      } else {
        process.env["MCP_OUTPUT_GUARD"] = previous;
      }
    }
  });
});

describe("readMcpResult readAll", () => {
  it.each([
    { raw: { nested: { emoji: "😀" } }, needsParse: false },
    { raw: [{ nested: { emoji: "😀" } }], needsParse: false },
    { raw: "malformed-envelope", needsParse: true },
  ])(
    "returns unfiltered retained $raw with only the necessary parsing",
    async ({ raw, needsParse }) => {
      const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-readall-raw-"));
      try {
        const saved = await retainMcpResult(raw, { outputDirectory });
        assert.ok(saved.resultRef !== undefined);
        const serialized = await readFile(saved.resultRef, "utf8");
        expect(serialized).toBe(JSON.stringify(raw));
        const parse = vi.spyOn(JSON, "parse");
        try {
          const result = await readMcpResult({ ref: saved.resultRef }, { outputDirectory });
          const expected = typeof raw === "string" ? raw : serialized;
          expect(result.content).toEqual([{ type: "text", text: expected }]);
          expect(parse.mock.calls.filter(([text]) => text === serialized)).toHaveLength(
            Number(needsParse),
          );
        } finally {
          parse.mockRestore();
        }
      } finally {
        await rm(outputDirectory, { recursive: true, force: true });
      }
    },
  );

  it("validates readAll format and paging incompatibility at runtime", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-readall-validate-"));
    try {
      const saved = await retainMcpResult({ structuredContent: { ok: true } }, { outputDirectory });
      assert.ok(typeof saved.resultRef === "string");
      const ref = saved.resultRef;

      const noFormat = await readMcpResult({ ref, readAll: true }, { outputDirectory });
      assert.ok("isError" in noFormat);
      expect(noFormat.isError).toBe(true);
      expect(noFormat.details).toMatchObject({
        error: "result_read_failed",
        message: 'readAll requires format: "structured"',
      });

      const withOffset = await readMcpResult(
        { ref, format: "structured", readAll: true, offset: 0 },
        { outputDirectory },
      );
      assert.ok("isError" in withOffset);
      expect(withOffset.isError).toBe(true);
      expect(withOffset.details).toMatchObject({
        error: "result_read_failed",
        message: "readAll cannot be combined with offset or limit",
      });

      const withLimit = await readMcpResult(
        { ref, format: "structured", readAll: true, limit: 100 },
        { outputDirectory },
      );
      assert.ok("isError" in withLimit);
      expect(withLimit.isError).toBe(true);
      expect(withLimit.details).toMatchObject({
        error: "result_read_failed",
        message: "readAll cannot be combined with offset or limit",
      });
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });

  it("returns the full multi-page selection in structuredContent while bounding content", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-readall-full-"));
    try {
      const rows = Array.from({ length: 2200 }, (_, i) => ({
        id: i,
        payload: `row-${i}-${"x".repeat(30)}`,
      }));
      const saved = await retainMcpResult(
        { structuredContent: { rows } },
        { outputDirectory, detailsMaxBytes: 1 },
      );
      assert.ok(typeof saved.resultRef === "string");
      const expected = JSON.stringify(rows);
      expect(Buffer.byteLength(expected, "utf8")).toBeGreaterThan(50 * 1024);

      const full = await readMcpResult(
        {
          ref: saved.resultRef,
          path: "/structuredContent/rows",
          format: "structured",
          readAll: true,
        },
        { outputDirectory },
      );
      assert.ok(full.details.error === undefined, full.details.message);
      assert.ok(!("isError" in full));
      const resolvedRef = await realpath(saved.resultRef);
      expect(full.structuredContent).toEqual({
        text: expected,
        ref: resolvedRef,
        path: "/structuredContent/rows",
        offset: 0,
        nextOffset: null,
        totalCharacters: expected.length,
      });
      expect(full.details).toEqual({
        ref: resolvedRef,
        path: "/structuredContent/rows",
        offset: 0,
        nextOffset: null,
        totalCharacters: expected.length,
      });
      const visible = full.content.map((block) => block.text).join("\n");
      expect(Buffer.byteLength(visible, "utf8")).toBeLessThanOrEqual(50 * 1024);
      expect(visible.split("\n").length).toBeLessThanOrEqual(2000);
      expect(visible).toContain("preview truncated");

      const plainText = Array.from(
        { length: 2200 },
        (_, i) => `plain-line-${i}-${"y".repeat(30)}`,
      ).join("\n");
      const plainArtifact = await saveMcpOutputStream(
        (async function* () {
          yield plainText;
        })(),
        outputDirectory,
      );
      assert.ok(typeof plainArtifact.path === "string");
      const plainFull = await readMcpResult(
        { ref: plainArtifact.path, format: "structured", readAll: true },
        { outputDirectory },
      );
      assert.ok(plainFull.details.error === undefined, plainFull.details.message);
      assert.ok(!("isError" in plainFull));
      const resolvedPlainRef = await realpath(plainArtifact.path);
      expect(plainFull.structuredContent).toEqual({
        text: plainText,
        ref: resolvedPlainRef,
        offset: 0,
        nextOffset: null,
        totalCharacters: plainText.length,
      });
      const plainVisible = plainFull.content.map((block) => block.text).join("\n");
      expect(Buffer.byteLength(plainVisible, "utf8")).toBeLessThanOrEqual(50 * 1024);
      expect(plainVisible.split("\n").length).toBeLessThanOrEqual(2000);
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });
});

describe("output values, previews, summaries, and script normalization", () => {
  it("guards utf8Head against zero and negative maxBytes", () => {
    expect(utf8Head("hello world", 0)).toBe("");
    expect(utf8Head("hello world", -1)).toBe("");
    expect(utf8Head("hello world", -50)).toBe("");
    expect(utf8Head("a😀b", 2)).toBe("a");
    expect(utf8Head("a😀b", 5)).toBe("a😀");
  });

  it("matches Buffer.byteLength across all UTF-8 code-point byte widths", () => {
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
  });

  it("slices whole code points without splitting surrogate pairs or negative lengths", () => {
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
    const dag = { a: shared, b: shared, list: [shared, shared] };
    const sparse: unknown[] = [];
    sparse[0] = 1;
    sparse[2] = 3;

    expect(roundTripsThroughJson(cyclicObj)).toBe(false);
    expect(roundTripsThroughJson(cyclicArr)).toBe(false);
    expect(roundTripsThroughJson(dag)).toBe(true);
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
    const nonJsonPayload = {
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
    };
    const wrapped = withMcpScriptOutput({
      content: [{ type: "text", text: "ok" }],
      details: { mcpResult: nonJsonPayload },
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
    const cyclicScripted = withMcpScriptOutput(cyclicBase);
    expect(cyclicScripted.structuredContent).toEqual({
      mcpAdapter: { omitted: true },
    });
    const cyclicNative = nativeMcpResult(cyclicBase);
    expect(cyclicNative.isError).toBe(true);
    expect("structuredContent" in cyclicNative).toBe(false);
  });

  it("truncates oversized image mimeTypes safely and avoids duplicate text byteLength scans in summaries", () => {
    const longMime = `image/${"x".repeat(112)}😀tail`;
    const longExtraKey = `${"k".repeat(118)}😀suffix`;
    const textBody = "line1\nline2 😀";
    const resourceBody = "res1\nres2\nres3";
    const expectedTextBytes = Buffer.byteLength(textBody, "utf8");
    const expectedResourceBytes = Buffer.byteLength(resourceBody, "utf8");
    const byteLengthSpy = vi.spyOn(Buffer, "byteLength");
    let summary: ReturnType<typeof summarizeMcpResult>;
    let byteLengthArgs: unknown[];
    try {
      summary = summarizeMcpResult(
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
      byteLengthArgs = byteLengthSpy.mock.calls.map(([arg]) => arg);
    } finally {
      byteLengthSpy.mockRestore();
    }

    expect(summary.contentSummary[0]).toEqual({
      type: "text",
      bytes: expectedTextBytes,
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
      bytes: expectedResourceBytes,
      lines: 3,
      textOmitted: true,
    });
    const extraKey = summary.extraFields?.[0]?.["key"];
    assert.ok(typeof extraKey === "string");
    expect(extraKey).toBe(`${"k".repeat(118)}…`);

    // One byteLength scan for textBody and one for resourceBody (not two each).
    expect(byteLengthArgs.filter((arg) => arg === textBody)).toHaveLength(1);
    expect(byteLengthArgs.filter((arg) => arg === resourceBody)).toHaveLength(1);
  });

  it("pages selected multi-byte rendered text accurately without per-character byteLength calls", async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), "mcp-reader-utf8-"));
    try {
      const text = "aé中😀\n".repeat(40);
      const saved = await retainMcpResult(
        { content: [{ type: "text", text }] },
        { outputDirectory, detailsMaxBytes: 1 },
      );
      assert.ok(typeof saved.resultRef === "string");
      const byteLengthSpy = vi.spyOn(Buffer, "byteLength");
      try {
        let offset = 0;
        let reconstructed = "";
        for (let i = 0; i < 40; i++) {
          const page = await readMcpResult(
            { ref: saved.resultRef, path: "/content/0/text", offset, limit: 25 },
            { outputDirectory, maxBytes: 160, maxLines: 4 },
          );
          expect(page.details.error).toBeUndefined();
          assert.ok(page.details.error === undefined);
          reconstructed += page.content[0]?.text ?? "";
          if (page.details.nextOffset === null) {
            break;
          }
          offset = page.details.nextOffset;
        }
        expect(reconstructed).toBe(text);
        // Only notice sizing calls byteLength, never per-character inside renderedPageEnd.
        expect(byteLengthSpy.mock.calls.length).toBeLessThan(40);
      } finally {
        byteLengthSpy.mockRestore();
      }
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  });
});
