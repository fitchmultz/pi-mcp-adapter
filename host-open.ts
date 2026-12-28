// Host-bound browser/path opening kept out of Pi-free standalone declaration graphs.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { platform } from "node:os";
import { throwIfAborted } from "./abort.ts";

async function execOpen(pi: ExtensionAPI, target: string, browser?: string, signal?: AbortSignal) {
  const options = signal ? { signal } : {};
  const hasBrowser = browser !== undefined && browser !== "";
  const os = platform();
  if (os === "win32") {
    const { default: open } = await import("open");
    throwIfAborted(signal);
    const launcher = await open(target, hasBrowser ? { app: { name: browser } } : undefined);
    return { code: launcher.exitCode ?? 1, stderr: "" };
  }
  // Keep pi.exec on macOS and Linux: open() resolves at spawn without the launcher's exit code.
  if (os === "darwin") {
    return pi.exec("open", hasBrowser ? ["-a", browser, target] : [target], options);
  }
  return pi.exec(hasBrowser ? browser : "xdg-open", [target], options);
}

export async function openUrl(
  pi: ExtensionAPI,
  url: string,
  browser?: string,
  signal?: AbortSignal,
): Promise<void> {
  const result = await execOpen(pi, url, browser, signal);
  if (result.code !== 0) {
    throw new Error(
      result.stderr !== "" ? result.stderr : `Failed to open browser (exit code ${result.code})`,
    );
  }
}

export async function openPath(pi: ExtensionAPI, targetPath: string): Promise<void> {
  const result = await execOpen(pi, targetPath);
  if (result.code !== 0) {
    throw new Error(
      result.stderr !== "" ? result.stderr : `Failed to open path (exit code ${result.code})`,
    );
  }
}
