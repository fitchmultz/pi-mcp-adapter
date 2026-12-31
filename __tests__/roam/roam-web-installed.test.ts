import assert from "node:assert/strict";
import { basename } from "node:path";
import { buildFacet, discoverPlugins } from "@earendil-works/chord/plugins";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { expect, it } from "vitest";
import { withInstalledWebPlugin } from "./roam-web-worker-harness.ts";

it("builds the installed web facet with its stylesheet and browser host packages", () =>
  withInstalledWebPlugin(async ({ directory }) => {
    const { plugins, problems } = await discoverPlugins(
      [directory],
      { kinds: ["server", "worker", "web"] },
      context,
    );
    expect(problems).toEqual([]);
    const plugin = plugins.find(({ dir }) => basename(dir) === "roam");
    assert(plugin);
    const built = await buildFacet(
      plugin,
      "web",
      {
        platform: "browser",
        plugins,
        api: { name: "@earendil-works/pi-roam", versions: ["v1"] },
        hostPackages: [
          "@earendil-works/pi-roam/v1",
          "@earendil-works/pi-roam/v1/web",
          "@earendil-works/pi-roam/v1/web/transcript",
          "react",
          "react/jsx-runtime",
          "@earendil-works/elanor-react",
        ],
      },
      context,
    );
    assert(
      built.kind === "script",
      built.kind === "failed" ? built.errors.join("\n") : "Expected a script",
    );
    expect(built.css?.text).toContain("--semantic-color-icon-positive");
  }));
