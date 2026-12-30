import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { guardMcpOutput, readMcpResult, saveMcpOutputStream } from "../../mcp-output-guard.ts";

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

it.each([
  ["cycle", /circular/i],
  ["bigint", /BigInt/],
  ["RangeError", /^Cannot serialize /],
] as const)(
  "reports a bounded retention failure on %s without saving an artifact",
  async (failure, error) => {
    const outputDirectory = await root();
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    const throwing = {
      toJSON() {
        throw new RangeError("Cannot serialize " + "x".repeat(100_000));
      },
    };
    const invalid = { cycle, bigint: 1n, RangeError: throwing }[failure];
    const content = [{ type: "text" as const, text: "prefix\n".repeat(90_000) }];
    const result = await guardMcpOutput(content, {
      outputDirectory,
      rawMcpResult: { content, invalid },
      maxBytes: 700,
    });
    expect(result.resultRef).toBeUndefined();
    expect(result.resultWriteError).toMatch(error);
    expect(result.mcpResult).toMatchObject({ omitted: true, rawResultBytes: 0 });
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

it("spills and reads back a result over the details byte limit with a bounded preview", async () => {
  const outputDirectory = await root();
  const repetitions = 180_000;
  const text = "😀\n".repeat(repetitions);
  const content = [{ type: "text" as const, text }];
  const rawMcpResult = { content };
  const raw = JSON.stringify(rawMcpResult);
  const bytes = Buffer.byteLength(raw, "utf8");
  const detailsMaxBytes = 1024 * 1024;
  expect(raw.length).toBeLessThan(detailsMaxBytes);
  expect(bytes).toBeGreaterThan(detailsMaxBytes);
  const result = await guardMcpOutput(content, {
    outputDirectory,
    rawMcpResult,
    prefix: "prefix:\n",
    suffix: "\n:suffix",
    maxBytes: 1000,
    maxLines: 12,
    detailsMaxBytes,
  });
  const { resultRef: ref, outputGuard: guard } = result;
  assert(ref !== undefined && guard !== undefined);
  expect((await stat(ref)).mode & 0o777).toBe(0o600);
  expect(await readFile(ref, "utf8")).toBe(raw);
  expect(result.mcpResult).toMatchObject({ omitted: true, rawResultBytes: bytes });
  expect(guard).toMatchObject({
    truncated: true,
    originalBytes: Buffer.byteLength(`prefix:\n${text}\n:suffix`),
    originalLines: repetitions + 3,
  });
  expect(guard.returnedBytes).toBeLessThanOrEqual(1000);
  expect(displayText(result.content[0])).toMatch(/^prefix:\n😀\n/);
  const offset = text.length - 24;
  const page = await readMcpResult({ ref, path: "/content/0/text", offset }, { outputDirectory });
  expect(page.content[0]?.text).toBe(text.slice(offset));
  expect(page.details).toMatchObject({ offset, totalCharacters: text.length });
});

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

it("does not split a surrogate pair when bounding a retention error message", async () => {
  const outputDirectory = await root();
  const throwing = {
    toJSON() {
      throw new RangeError(`${"e".repeat(199)}😀tail`);
    },
  };
  const result = await guardMcpOutput([{ type: "text", text: "ok" }], {
    outputDirectory,
    rawMcpResult: { content: [{ type: "text", text: "ok" }], invalid: throwing },
  });
  expect(result.resultWriteError).toBe("e".repeat(199));
  expect(result.resultWriteError?.includes("\ud83d")).toBe(false);
});

function displayText(
  block: Awaited<ReturnType<typeof guardMcpOutput>>["content"][number] | undefined,
): string {
  assert(block?.type === "text");
  return block.text;
}
