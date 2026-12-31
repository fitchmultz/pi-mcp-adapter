import { expect, it, onTestFinished } from "vitest";
import { createActivationFixture } from "../fixtures/strict-activation-boundaries.ts";

it.each([
  { name: "tools only", capabilities: { tools: {} }, listsResources: false },
  { name: "resources", capabilities: { tools: {}, resources: {} }, listsResources: true },
])(
  "requests the resource catalog only when negotiated ($name)",
  async ({ capabilities, listsResources }) => {
    const host = await createActivationFixture();
    onTestFinished(() => host.dispose());
    const wire = await host.wire({ capabilities });
    wire.updateCatalogs("guide");
    const state = host.state();
    const connection = await state.manager.connect("demo", wire.definition);
    expect(connection.tools.map((tool) => tool.name)).toEqual(["guide"]);
    expect(wire.methods.includes("resources/list")).toBe(listsResources);
    expect(connection.resources).toEqual(
      listsResources ? [{ name: "guide", uri: "file://guide" }] : [],
    );
  },
);
