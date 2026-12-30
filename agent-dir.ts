import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function expandHomePath(value: string): string {
  if (value === "~") {
    return homedir();
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

export function getAgentDir(): string {
  const configured = process.env["PI_CODING_AGENT_DIR"]?.trim();
  if (configured === undefined || configured === "") {
    return join(homedir(), ".pi", "agent");
  }
  return resolve(expandHomePath(configured));
}

export function getAgentPath(...segments: string[]): string {
  return join(getAgentDir(), ...segments);
}

export function getAdapterPath(...segments: string[]): string {
  return adapterPathIn(getAgentDir(), ...segments);
}

export function adapterPathIn(agentDir: string, ...segments: string[]): string {
  return join(agentDir, "fitch-mcp-adapter", ...segments);
}

export function getMetadataCachePath(agentDir = getAgentDir()): string {
  return adapterPathIn(agentDir, "mcp-cache.json");
}
