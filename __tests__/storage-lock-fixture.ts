import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, vi } from "vitest";

export const workerPath = fileURLToPath(
  new URL("./fixtures/storage-lock-worker.ts", import.meta.url),
);

export function storageRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "storage-lock-")));
  vi.stubEnv("PI_CODING_AGENT_DIR", root);
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

type StorageWorker = {
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  exited: Promise<unknown[]>;
  stderr: () => string;
};

export function startWorker(
  kind: string,
  argument: string = "",
  mode: "read" | "write" = "write",
): StorageWorker {
  const child = spawn(process.execPath, [workerPath, kind, argument, mode], {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (data: string) => {
    stderr += data;
  });
  const exited = once(child, "exit");
  const ready = Promise.race([
    once(child.stdout, "data").then(([data]) => expect(String(data)).toBe("locked\n")),
    exited.then(() => {
      throw new Error(`Storage worker exited before acquiring its lock: ${stderr}`);
    }),
  ]);
  return { child, ready, exited, stderr: (): string => stderr };
}
