import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { toolErrorOverride } from "../error-signal.ts";
import { nativeMcpResult } from "../mcp-script-output.ts";
import { executeCall, executeDescribe, executeSearch } from "../proxy-modes.ts";
import { isToolCallApprovalRequired } from "../tool-approval.ts";
import { firstText, parsedRecord } from "./fixtures/proxy-runtime.ts";
import {
  approvalTool,
  approve,
  createApprovalFallback,
  createApprovalState,
  type ApprovalUi,
} from "./tool-approval-fixture.ts";

it.each([
  { server: "demo", name: "search-records", rule: "search-records", prefix: "server" },
  { server: "demo", name: "search-records", rule: "search_records", prefix: "server" },
  { server: "demo", name: "search-records", rule: "demo_search_records", prefix: "server" },
  { server: "docs-mcp", name: "read_handbook", rule: "docs_read_*", prefix: "short" },
] as const)(
  "matches the approval rule $rule for $server/$name",
  ({ server, name, rule, prefix }) => {
    expect(
      isToolCallApprovalRequired(
        { mcpServers: { [server]: { toolPrefix: prefix } }, settings: { approveTools: [rule] } },
        server,
        { originalName: name },
      ),
    ).toBe(true);
  },
);

it("fails closed headlessly with a structured approval_required result", async () => {
  const { state, definition } = createApprovalState();
  const connection = await state.manager.connect("demo", definition);
  const callTool = vi.spyOn(connection.client, "callTool");

  const result = await executeCall(state, {
    toolName: approvalTool.name,
    args: { query: "private" },
  });
  expect(result).toMatchObject({
    isError: true,
    details: { mode: "call", error: "approval_required", server: "demo", tool: "search-records" },
  });
  expect(toolErrorOverride(result.details)).toEqual({ isError: true });
  expect(firstText(result)).toContain("approval-gated");
  expect(callTool).not.toHaveBeenCalled();
});

it.each(["gateway", "direct"])("denies %s calls without dispatching", async (entry) => {
  const { state, definition, select, host } = await createApprovalFallback();
  select.mockResolvedValue("Deny");
  const connection = await state.manager.connect("demo", definition);
  const callTool = vi.spyOn(connection.client, "callTool");
  const result = await (entry === "gateway"
    ? executeCall(state, { toolName: approvalTool.name, args: {} })
    : createDirectToolExecutor(
        () => state,
        () => null,
        { ...approvalTool, serverName: "demo", prefixedName: approvalTool.name },
      )(
        "call-1",
        {},
        undefined,
        undefined,
        host.runner.createToolContext("call-1", state.owner.signal),
      ));

  expect(result).toMatchObject({
    isError: true,
    details: { error: "approval_denied", server: "demo", tool: "search-records" },
  });
  expect(nativeMcpResult(result).isError).toBe(true);
  expect(callTool).not.toHaveBeenCalled();
});

it("marks gated tools in describe and search output without hiding them", () => {
  const { state } = createApprovalState();
  expect(parsedRecord(firstText(executeDescribe(state, approvalTool.name)))).toMatchObject({
    name: "search-records",
    approvalRequired: true,
  });
  expect(firstText(executeSearch(state, { query: "search", includeSchemas: false }))).toContain(
    "(requires approval)",
  );
});

it.each([
  { choice: "Allow once", repeats: true },
  { choice: "Allow for session", repeats: false },
])("serializes concurrent $choice prompts", async ({ choice, repeats }) => {
  const { state, select } = await createApprovalFallback();
  const first = Promise.withResolvers<string>();
  select.mockReturnValueOnce(first.promise);
  const pending = [approve(state, { query: "first" }), approve(state, { query: "second" })];

  await expect.poll(() => select.mock.calls.length).toBe(1);
  first.resolve(choice);
  await expect(Promise.all(pending)).resolves.toEqual([{ ok: true }, { ok: true }]);
  expect(select.mock.calls.slice(1).map(([title]) => title.includes('"second"'))).toEqual(
    repeats ? [true] : [],
  );
});

it("keeps later callers queued after an earlier waiter aborts", async () => {
  const { state, select } = await createApprovalFallback();
  const first = Promise.withResolvers<string>();
  select.mockReturnValueOnce(first.promise);
  const active = approve(state, { query: "first" });
  await expect.poll(() => select.mock.calls.length).toBe(1);

  const controller = new AbortController();
  const cancelled = approve(state, { query: "cancelled" }, controller.signal);
  const reason = new Error("cancelled while waiting for approval");
  controller.abort(reason);
  await expect(cancelled).rejects.toBe(reason);

  const later = approve(state, { query: "later" });
  await setImmediate();
  expect(select).toHaveBeenCalledOnce();
  first.resolve("Allow once");
  await expect(Promise.all([active, later])).resolves.toEqual([{ ok: true }, { ok: true }]);
  expect(select).toHaveBeenCalledTimes(2);
  expect(select.mock.calls[1]?.[0]).toContain('"later"');
});

it("forwards the caller's cancellation to an open plain select", async () => {
  const { state, select } = await createApprovalFallback();
  const opened = Promise.withResolvers<Parameters<ApprovalUi["select"]>[2]>();
  const dismissed = Promise.withResolvers<undefined>();
  select.mockImplementation((_title, _choices, options) => {
    opened.resolve(options);
    return dismissed.promise;
  });
  const controller = new AbortController();
  const reason = new Error("stopped");
  const pending = approve(state, {}, controller.signal);
  const options = await opened.promise;
  expect(options?.signal?.aborted).toBe(false);
  controller.abort(reason);

  await expect(pending).rejects.toBe(reason);
  expect(options?.signal?.reason).toBe(reason);
  dismissed.resolve(undefined);
});
