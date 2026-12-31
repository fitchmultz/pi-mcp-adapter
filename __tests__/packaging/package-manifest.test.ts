import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { satisfies } from "semver";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const stringRecord = z.record(z.string(), z.string());
const packageJson = z
  .object({
    name: z.string().optional(),
    version: z.string().optional(),
    description: z.string().optional(),
    keywords: z.array(z.string()).optional(),
    bin: stringRecord.optional(),
    repository: z.object({ url: z.string().optional() }).optional(),
    dependencies: stringRecord.optional(),
    devDependencies: stringRecord.optional(),
    files: z.array(z.string()).optional(),
    chord: z.object({ plugins: z.array(z.string()).optional() }).optional(),
    peerDependencies: stringRecord.optional(),
    peerDependenciesMeta: z
      .record(z.string(), z.object({ optional: z.boolean().optional() }))
      .optional(),
    exports: z.record(z.string(), z.record(z.string(), z.string())).optional(),
    types: z.string().optional(),
    engines: stringRecord.optional(),
    scripts: stringRecord.optional(),
  })
  .parse(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")));

const hostPeerPackages = [
  "@earendil-works/chord",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-durable",
  "@earendil-works/pi-roam",
  "@earendil-works/pi-tui",
  "typebox",
];

describe("package.json files", () => {
  it("uses the owned package, helper executable and repository", () => {
    expect(packageJson.name).toBe("@fitchmultz/pi-mcp-adapter");
    expect(packageJson.bin).toEqual({ "fitch-mcp-adapter": "cli.js" });
    expect(
      readFileSync(join(repoRoot, "cli.js"), "utf-8").startsWith("#!/usr/bin/env node\n"),
    ).toBe(true);
    const nodeRange = packageJson.engines?.["node"];
    expect(nodeRange).toBeTruthy();
    expect(satisfies("24.0.0", nodeRange ?? "")).toBe(true);
    expect(packageJson.repository?.url).toBe(
      "git+https://github.com/fitchmultz/pi-mcp-adapter.git",
    );
  });

  it("exports only the compiled runtime, durable adapter, and declarations", async () => {
    expect(packageJson.types).toBe("./dist/index.d.ts");
    expect(packageJson.exports).toEqual({
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./types": { types: "./dist/public-types.d.ts", default: "./dist/public-types.js" },
      "./runtime": { types: "./dist/public-runtime.d.ts", default: "./dist/public-runtime.js" },
      "./durable": { types: "./dist/durable.d.ts", default: "./dist/durable.js" },
    });
    expect(packageJson.files).toEqual([
      "dist",
      "cli.js",
      "roam",
      "README.md",
      "OAUTH.md",
      "CHANGELOG.md",
      "LICENSE",
    ]);
    for (const target of Object.values(packageJson.exports ?? {})) {
      for (const relPath of Object.values(target)) {
        expect(existsSync(join(repoRoot, relPath)), `missing export target ${relPath}`).toBe(true);
      }
    }
    for (const entry of packageJson.files ?? []) {
      expect(existsSync(join(repoRoot, entry)), `missing packaged file ${entry}`).toBe(true);
    }
    expect(packageJson.keywords).toContain("pi-roam-plugin");
    expect(packageJson.chord).toEqual({ plugins: ["roam"] });
    const roamManifest = z
      .object({
        name: z.string(),
        version: z.string(),
        description: z.string(),
      })
      .parse(JSON.parse(readFileSync(join(repoRoot, "roam/plugin.json"), "utf-8")));
    expect(roamManifest.name).toBe("fitchmultz.mcpadapter");
    expect(roamManifest).toMatchObject({
      version: packageJson.version,
      description: packageJson.description,
    });
    const runtimeExports: Record<string, unknown> = await import("../../dist/public-runtime.js");
    expect(Object.keys(runtimeExports).toSorted()).toEqual([
      "McpServerManager",
      "authenticate",
      "completeAuthFromInput",
      "createOAuthRuntime",
      "getMcpDiscoverySummary",
      "getServerProvenance",
      "loadMcpConfig",
      "removeAuth",
      "shutdownOAuth",
      "startAuth",
      "supportsOAuth",
    ]);
    const durableExports: Record<string, unknown> = await import("../../dist/durable.js");
    expect(Object.keys(durableExports).toSorted()).toEqual([
      "createDurableMcpAdapter",
      "hasAdapterSpecificServerConfig",
    ]);
  });
});

describe("public OAuth client metadata", () => {
  it("ships the shared native public-client identity with the compiled runtime", () => {
    const metadata: unknown = JSON.parse(
      readFileSync(join(repoRoot, "dist/docs/client-metadata.json"), "utf-8"),
    );

    expect(metadata).toEqual({
      client_id: "https://fitchmultz.github.io/pi-mcp-adapter/client-metadata.json",
      client_name: "Fitch MCP Adapter",
      client_uri: "https://github.com/fitchmultz/pi-mcp-adapter",
      redirect_uris: [
        "http://localhost:19876/callback",
        "http://127.0.0.1:19876/callback",
        "http://[::1]:19876/callback",
      ],
      application_type: "native",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });
});

describe("package.json dependency policy", () => {
  it("keeps Pi host packages optional with wildcard peers and exact dev pins", () => {
    for (const name of hostPeerPackages) {
      expect(packageJson.peerDependencies?.[name]).toBe("*");
      expect(packageJson.peerDependenciesMeta?.[name]?.optional).toBe(true);
      expect(packageJson.dependencies?.[name]).toBeUndefined();
      expect(packageJson.devDependencies?.[name]).toMatch(/^\d+\.\d+\.\d+$/);
    }
    for (const name of [
      "@earendil-works/pi-ai",
      "@earendil-works/pi-durable",
      "@earendil-works/pi-roam",
      "@earendil-works/pi-tui",
    ]) {
      expect(packageJson.devDependencies?.[name]).toBe(
        packageJson.devDependencies?.["@earendil-works/pi-coding-agent"],
      );
    }
    const lock = z
      .object({
        packages: z.record(
          z.string(),
          z.object({ version: z.string().optional(), dependencies: stringRecord.optional() }),
        ),
      })
      .parse(JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf-8")));
    const baseline = lock.packages["node_modules/@earendil-works/pi-coding-agent"];
    expect(baseline?.version).toBe(
      packageJson.devDependencies?.["@earendil-works/pi-coding-agent"],
    );
    expect(packageJson.devDependencies?.["typebox"]).toBe(baseline?.dependencies?.["typebox"]);
  });

  it("uses stable split SDK v2 and Apps v2 without SDK v1", () => {
    const deps = packageJson.dependencies ?? {};
    expect(deps["@modelcontextprotocol/sdk"]).toBeUndefined();
    expect(deps["@modelcontextprotocol/client"]).toBe(deps["@modelcontextprotocol/core"]);
    expect(packageJson.devDependencies?.["@modelcontextprotocol/server"]).toBe(
      deps["@modelcontextprotocol/core"],
    );
    expect(deps["@modelcontextprotocol/ext-apps"]).toMatch(/^2\./);
    expect(deps["@modelcontextprotocol/server"]).toBeUndefined();
    expect(packageJson.peerDependencies?.["@modelcontextprotocol/server"]).toBeUndefined();
    expect(packageJson.peerDependencies?.["zod"]).toBeUndefined();
    expect(deps["ajv"]).toBeUndefined();
    expect(deps["ajv-formats"]).toBeUndefined();
  });

  it("builds the committed bridge with development-only esbuild", () => {
    expect(packageJson.scripts?.["build:bridge"]).toBe("node ./scripts/build-app-bridge.mjs");
    expect(packageJson.devDependencies?.["esbuild"]).toBeDefined();
    expect(packageJson.dependencies?.["esbuild"]).toBeUndefined();
  });

  it("uses the same Apps v2 graph in the interactive visualizer", () => {
    const example = z
      .object({ dependencies: stringRecord, devDependencies: stringRecord })
      .parse(
        JSON.parse(
          readFileSync(join(repoRoot, "examples/interactive-visualizer/package.json"), "utf-8"),
        ),
      );
    for (const name of ["client", "core", "ext-apps"]) {
      expect(example.dependencies[`@modelcontextprotocol/${name}`]).toBe(
        packageJson.dependencies?.[`@modelcontextprotocol/${name}`],
      );
    }
    expect(example.dependencies["@modelcontextprotocol/server"]).toBe(
      packageJson.devDependencies?.["@modelcontextprotocol/server"],
    );
    expect(example.dependencies["@modelcontextprotocol/sdk"]).toBeUndefined();
    expect(example.dependencies["chart.js"]).toBe(packageJson.devDependencies?.["chart.js"]);
    expect(example.dependencies["zod"]).toBe(packageJson.dependencies?.["zod"]);
    expect(example.devDependencies["esbuild"]).toBe(packageJson.devDependencies?.["esbuild"]);
  });
});
