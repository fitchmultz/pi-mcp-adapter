import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { guardMcpOutput, saveMcpOutputStream } from "../../mcp-output-guard.ts";

async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "mcp-retention-"));
  onTestFinished(async () => rm(path, { recursive: true, force: true }));
  return path;
}

async function listArtifacts(path: string): Promise<string[]> {
  const dirs = await readdir(path, { withFileTypes: true });
  return (
    await Promise.all(
      dirs.filter((dir) => dir.isDirectory()).map((dir) => readdir(join(path, dir.name))),
    )
  ).flat();
}

it.each(["cycle", "bigint", "throwing toJSON"])(
  "removes a partially written JSON artifact on %s",
  async (failure) => {
    const outputDirectory = await root();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const throwing = {
      toJSON() {
        throw new RangeError("Cannot serialize " + "x".repeat(100_000));
      },
    };
    const invalid = { cycle, bigint: 1n, "throwing toJSON": throwing }[failure];
    const content = [{ type: "text" as const, text: "prefix\n".repeat(90_000) }];
    const result = await guardMcpOutput(content, {
      outputDirectory,
      rawMcpResult: { content, invalid },
      maxBytes: 700,
    });
    expect(result.resultRef).toBeUndefined();
    expect(result.resultWriteError).toBeTruthy();
    expect(result.mcpResult).toMatchObject({ omitted: true });
    expect(JSON.stringify(result.mcpResult).length).toBeLessThan(700);
    expect(displayText(result.content[0])).toContain("Full result could not be saved");
    expect(result.outputGuard?.returnedBytes).toBeLessThanOrEqual(700);
    expect(await listArtifacts(outputDirectory)).toEqual([]);
  },
);

it("returns bounded details and a visible notice even if writing disabled-guard output fails", async () => {
  const rootDir = await root();
  const outputDirectory = join(rootDir, "not-a-directory");
  await writeFile(outputDirectory, "keep this");
  const result = await guardMcpOutput([{ type: "text", text: "small" }], {
    outputDirectory,
    enabled: false,
    rawMcpResult: { extra: "large".repeat(200_000) },
  });
  expect(result.resultRef).toBeUndefined();
  expect(JSON.stringify(result.mcpResult).length).toBeLessThan(700);
  expect(displayText(result.content[1])).toContain("MCP result could not be saved");
  expect(await readFile(outputDirectory, "utf8")).toBe("keep this");
});

it("does not publish a reference for an interrupted plain stream", async () => {
  const outputDirectory = await root();
  async function* chunks(): AsyncGenerator<string> {
    yield "valid first chunk";
    throw new Error("stream interrupted");
  }
  await expect(saveMcpOutputStream(chunks(), outputDirectory)).resolves.toEqual({
    error: "stream interrupted",
  });
  expect(await listArtifacts(outputDirectory)).toEqual([]);
});

it("streams an envelope larger than the engine string limit and composes only a bounded display head", async () => {
  const outputDirectory = await root();
  const text = "x".repeat(1024 * 1024) + "\n😀";
  const blocks = Math.floor(constants.MAX_STRING_LENGTH / text.length) + 1;
  const content = Array.from({ length: blocks }, () => ({ type: "text" as const, text }));
  const result = await guardMcpOutput(content, {
    outputDirectory,
    rawMcpResult: { content },
    prefix: "prefix:\n",
    suffix: "\n:suffix",
    maxBytes: 1000,
    maxLines: 12,
    // Several encoder chunks fit before the guard switches to the file.
    detailsMaxBytes: 1024 * 1024,
  });
  const { resultRef: ref, outputGuard: guard } = result;
  assert(ref !== undefined && guard !== undefined);
  const block = JSON.stringify(content[0]);
  const bytes =
    Buffer.byteLength('{"content":[]}') + blocks * Buffer.byteLength(block) + blocks - 1;
  expect((await stat(ref)).size).toBe(bytes);
  expect((await stat(ref)).mode & 0o777).toBe(0o600);
  expect(result.mcpResult).toMatchObject({ omitted: true, rawResultBytes: bytes });
  expect(guard).toMatchObject({
    truncated: true,
    originalBytes:
      Buffer.byteLength(text) * blocks + blocks - 1 + Buffer.byteLength("prefix:\n\n:suffix"),
    originalLines: 2 * blocks + 2,
  });
  expect(guard.returnedBytes).toBeLessThanOrEqual(1000);
  expect(displayText(result.content[0])).toMatch(/^prefix:\nx+/);
  const handle = await open(ref);
  try {
    const head = Buffer.alloc(50);
    const tail = Buffer.alloc(15);
    await handle.read(head, 0, head.length, 0);
    await handle.read(tail, 0, tail.length, bytes - tail.length);
    expect(head.toString()).toBe(`{"content":[${block}`.slice(0, head.length));
    expect(tail).toEqual(Buffer.from(`${block}]}`).subarray(-tail.length));
  } finally {
    await handle.close();
  }
}, 60_000);

it("counts and spills split surrogate affixes as the same joined UTF-8 text", async () => {
  const outputDirectory = await root();
  const text = "\ude00" + "\nline".repeat(1800) + "\ud83d";
  const expected = `\ud83d${text}\ude00`;
  const result = await guardMcpOutput([{ type: "text", text }], {
    outputDirectory,
    prefix: "\ud83d",
    suffix: "\ude00",
    maxBytes: 500,
    maxLines: 7,
  });
  const guard = result.outputGuard;
  assert(guard?.fullOutputPath !== undefined);
  expect(await readFile(guard.fullOutputPath, "utf8")).toBe(expected);
  expect(guard.originalBytes).toBe(Buffer.byteLength(expected));
  expect(guard.originalLines).toBe(1801);
});

function displayText(
  block: Awaited<ReturnType<typeof guardMcpOutput>>["content"][number] | undefined,
): string {
  assert(block?.type === "text");
  return block.text;
}
