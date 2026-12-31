import { UrlElicitationRequiredError } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { requireValue } from "../fixtures/extension-lifecycle.ts";
import { connectionTestContext } from "./fixtures/connection-test-context.ts";
import { createInMemoryPeer, createMockUi, stdioDef } from "./fixtures/manager-peer.ts";

describe("manager URL elicitation lifecycle", () => {
  it("cancels remaining browser prompts when elicitation is disabled mid-flow", async () => {
    const t = await connectionTestContext();
    const manager = t.manager();
    const opened: string[] = [];
    const ui = createMockUi(async () => {
      manager.setElicitationConfig(undefined);
      return "Open";
    });
    manager.setElicitationConfig({
      allowUrl: true,
      ui,
      openBrowser: async (url) => {
        opened.push(url);
      },
    });

    const result = await manager.handleUrlElicitationRequired(
      "demo",
      new UrlElicitationRequiredError([
        { mode: "url", message: "First", elicitationId: "u1", url: "https://example.test/one" },
        { mode: "url", message: "Second", elicitationId: "u2", url: "https://example.test/two" },
      ]),
    );

    expect(result).toBe("cancel");
    expect(opened).toEqual(["https://example.test/one"]);
    expect(ui.select).toHaveBeenCalledTimes(1);
  });

  it("ignores a late browser completion from a retired connection", async () => {
    const t = await connectionTestContext();
    const manager = t.manager();
    const browserGate = Promise.withResolvers<undefined>();
    const browserStarted = Promise.withResolvers<undefined>();
    const ui = createMockUi(async () => "Open");

    let openCall = 0;
    manager.setElicitationConfig({
      allowUrl: true,
      ui,
      openBrowser: async () => {
        openCall += 1;
        if (openCall === 1) {
          browserStarted.resolve(undefined);
          await browserGate.promise;
        }
      },
    });

    const peer1 = createInMemoryPeer(t);
    const peer2 = createInMemoryPeer(t);

    let transportIndex = 0;
    manager.setTransportHooks({
      createStdioTransport: () =>
        transportIndex++ === 0 ? peer1.clientTransport : peer2.clientTransport,
    });

    const conn1 = await manager.connect("demo", stdioDef);
    const elicitationReply = peer1.request("elicitation/create", {
      mode: "url",
      message: "Sign in on old connection",
      elicitationId: "stale-elicit-id",
      url: "https://example.test/old",
    });

    await browserStarted.promise;
    manager.retire("demo", conn1);
    await manager.connect("demo", stdioDef);

    browserGate.resolve(undefined);
    await elicitationReply;

    // A completion notification on the replacement connection for the stale ID must not fire a notify.
    await peer2.notify("notifications/elicitation/complete", { elicitationId: "stale-elicit-id" });
    await requireValue(manager.getConnection("demo")).client.ping();

    const completedNotifications = ui.notify.mock.calls.filter(([message]) =>
      message.includes("MCP browser interaction for demo completed"),
    );
    expect(completedNotifications).toHaveLength(0);
  });

  it("keeps browser completions working when the host reapplies equivalent settings", async () => {
    const t = await connectionTestContext();
    const manager = t.manager();
    const ui = createMockUi(async () => "Open");
    const openBrowser = async () => {};
    const runtimeController = new AbortController();
    manager.setElicitationConfig({
      allowUrl: true,
      ui,
      openBrowser,
      signal: runtimeController.signal,
    });

    const peer = createInMemoryPeer(t);

    manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });
    await manager.connect("demo", stdioDef);

    manager.setElicitationConfig({
      allowUrl: true,
      ui,
      openBrowser,
      signal: runtimeController.signal,
    });

    const reply = await peer.request("elicitation/create", {
      mode: "url",
      message: "Sign in after reconcile",
      elicitationId: "post-reconcile-id",
      url: "https://example.test/reconcile",
    });
    expect(reply).toMatchObject({ result: { action: "accept" } });

    await peer.notify("notifications/elicitation/complete", {
      elicitationId: "post-reconcile-id",
    });
    await requireValue(manager.getConnection("demo")).client.ping();
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(1);
  });

  it("holds early completion until the remaining browser prompt is accepted", async () => {
    const t = await connectionTestContext();
    const manager = t.manager();
    const peer = createInMemoryPeer(t);

    manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });

    const secondPromptStarted = Promise.withResolvers<undefined>();
    const secondPromptDecision = Promise.withResolvers<string | undefined>();
    let selectCall = 0;
    const ui = createMockUi(async () => {
      selectCall += 1;
      if (selectCall === 1) {
        return "Open";
      }
      if (selectCall === 2) {
        secondPromptStarted.resolve(undefined);
        return await secondPromptDecision.promise;
      }
      throw new Error("Unexpected additional URL prompt");
    });
    manager.setElicitationConfig({ allowUrl: true, ui, openBrowser: async () => {} });
    await manager.connect("demo", stdioDef);

    const acceptedFlow = manager.handleUrlElicitationRequired(
      "demo",
      new UrlElicitationRequiredError([
        { mode: "url", message: "First", elicitationId: "early-1", url: "https://example.test/1" },
        { mode: "url", message: "Second", elicitationId: "early-2", url: "https://example.test/2" },
      ]),
    );
    await secondPromptStarted.promise;
    await peer.notify("notifications/elicitation/complete", { elicitationId: "early-1" });
    await requireValue(manager.getConnection("demo")).client.ping();
    // Not notified yet while URL #2 is still pending.
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(0);

    secondPromptDecision.resolve("Open");
    await expect(acceptedFlow).resolves.toBe("accept");

    // Early completion for early-1 is delivered immediately upon commit.
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(1);

    // A duplicate completion for early-1 must NOT fire again (proving no ID leak).
    await peer.notify("notifications/elicitation/complete", { elicitationId: "early-1" });
    await peer.notify("notifications/elicitation/complete", { elicitationId: "early-2" });
    await requireValue(manager.getConnection("demo")).client.ping();
    expect(
      ui.notify.mock.calls.filter(([msg]) =>
        msg.includes("MCP browser interaction for demo completed"),
      ),
    ).toHaveLength(2);
  });

  it.each(["accept", "decline", "cancel"] as const)(
    "handles completion during browser launch when the batch ends in %s",
    async (outcome) => {
      const t = await connectionTestContext();
      const manager = t.manager();
      const peer = createInMemoryPeer(t);

      manager.setTransportHooks({ createStdioTransport: () => peer.clientTransport });

      const firstUrl = {
        mode: "url" as const,
        message: "First",
        elicitationId: "launch-1",
        url: "https://example.test/1",
      };
      const elicitations = [firstUrl];
      if (outcome === "decline") {
        elicitations.push({
          ...firstUrl,
          message: "Second",
          elicitationId: "launch-2",
          url: "https://example.test/2",
        });
      }
      const decisions = ["Open", outcome === "decline" ? "Decline" : "Cancel"];
      const ui = createMockUi(async () => decisions.shift());
      const completionCount = () =>
        ui.notify.mock.calls.filter(([msg]) =>
          msg.includes("MCP browser interaction for demo completed"),
        ).length;
      const completionHandled = Promise.withResolvers<undefined>();
      const launch = Promise.withResolvers<undefined>();
      const sendCompletion = async () => {
        await peer.notify("notifications/elicitation/complete", {
          elicitationId: firstUrl.elicitationId,
        });
        await requireValue(manager.getConnection("demo")).client.ping();
      };
      manager.setElicitationConfig({
        allowUrl: true,
        ui,
        openBrowser: async () => {
          await sendCompletion();
          completionHandled.resolve(undefined);
          await launch.promise;
        },
      });
      await manager.connect("demo", stdioDef);
      const flow = manager.handleUrlElicitationRequired(
        "demo",
        new UrlElicitationRequiredError(elicitations),
      );

      await completionHandled.promise;
      const countBeforeCommit = completionCount();
      if (outcome === "cancel") {
        launch.reject(new Error("browser launch failed"));
      } else {
        launch.resolve(undefined);
      }
      await expect(flow).resolves.toBe(outcome);
      expect(countBeforeCommit).toBe(0);
      const expectedCount = outcome === "accept" ? 1 : 0;
      expect(completionCount()).toBe(expectedCount);
      await sendCompletion();
      expect(completionCount()).toBe(expectedCount);
    },
  );
});
