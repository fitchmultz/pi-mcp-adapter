import { describe, expect, it } from "vitest";
import { extractStdioCallbackPort } from "../connection-stdio.ts";

describe("mcp-remote callback port detection", () => {
  it.each([
    { launcherArgs: ["-y", "--package", "mcp-remote"], remoteArgs: [] },
    { launcherArgs: ["-p", "mcp-remote"], remoteArgs: [] },
    { launcherArgs: ["--package", "mcp-remote@0.17.4"], remoteArgs: [] },
    {
      launcherArgs: ["--package", "mcp-remote"],
      remoteArgs: ["--header", "Authorization: Bearer token"],
    },
    {
      launcherArgs: ["--package", "mcp-remote"],
      remoteArgs: ["--header-file", "headers.txt"],
    },
  ])("finds the port after npx $launcherArgs -- mcp-remote with $remoteArgs", (entry) => {
    expect(
      extractStdioCallbackPort("npx", [
        ...entry.launcherArgs,
        "--",
        "mcp-remote",
        "https://server/mcp",
        "8787",
        ...entry.remoteArgs,
      ]),
    ).toBe(8787);
  });
});
