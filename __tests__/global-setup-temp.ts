import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    tempRoot: string;
  }
}

export default function setup(project: TestProject): () => void {
  const tempBase = process.platform === "darwin" ? "/tmp" : tmpdir();
  const runRoot = mkdtempSync(join(tempBase, "p-"));
  project.provide("tempRoot", runRoot);
  return () => rmSync(runRoot, { recursive: true, force: true });
}
