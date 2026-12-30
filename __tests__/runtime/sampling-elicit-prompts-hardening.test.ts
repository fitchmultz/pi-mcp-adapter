import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Api, Model } from "@earendil-works/pi-ai";
import { initTheme, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  Client,
  InMemoryTransport,
  ProtocolErrorCode,
  type ElicitRequest,
  type ElicitRequestFormParams,
  type GetPromptResult,
} from "@modelcontextprotocol/client";
import {
  handleSamplingRequest,
  type SamplingCompletionResult,
  type SamplingHandlerOptions,
  type SamplingUsageRecord,
} from "../../sampling-handler.ts";
import {
  coerceAndValidateFormValues,
  handleElicitationRequest,
  type ElicitationUIContext,
  type ElicitationValue,
} from "../../elicitation-handler.ts";
import { collectValidField, formatReviewValue } from "../../elicitation-form-dialog.ts";
import { validationProperty } from "../../elicitation-form-schema.ts";
import { createPromptCommand, parsePromptArgs, resolvePromptArgs } from "../../prompts.ts";
import { resolveCompletionTarget } from "../../prompt-completions.ts";
import { formatPromptContent, formatPromptResult } from "../../prompt-content.ts";
import { executeGetPrompt, fetchPromptWithRecovery } from "../../prompt-tools.ts";
import { resolveCachedPrompts } from "../../prompt-catalog.ts";
import { executeResourceList } from "../../resource-tools.ts";
import type { PromptMetadata, ServerDefinition } from "../../types.ts";
import type { ServerConnection } from "../../server-manager.ts";
import { createPanelHost } from "../fixtures/panel-host.ts";
import { createTestExtensionContext } from "../test-extension-context.ts";
import { createTestState } from "../test-state.ts";
import { createElicitationUi } from "./fixtures/elicitation-ui.ts";

type SamplingRequest = Parameters<typeof handleSamplingRequest>[1];
type PiSamplingOptions = SamplingHandlerOptions<Model<Api>>;

const ZERO_USAGE = {
  input: 1,
  output: 2,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 3,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const BASE_MODEL: Model<"anthropic-messages"> = {
  provider: "anthropic",
  id: "claude-sonnet",
  api: "anthropic-messages",
  name: "Claude Sonnet",
  baseUrl: "https://api.anthropic.com",
  input: ["text"],
  reasoning: false,
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
};

const CUSTOM_ACTIVE_MODEL: Model<"anthropic-messages"> = {
  ...BASE_MODEL,
  id: "custom-active-only",
  name: "Custom Active Only",
};

function samplingReq(overrides: Partial<SamplingRequest["params"]> = {}): SamplingRequest {
  return {
    method: "sampling/createMessage",
    params: {
      messages: [{ role: "user", content: { type: "text", text: "Hello" } }],
      maxTokens: 32,
      ...overrides,
    },
  };
}

function completionResult(
  overrides: Partial<SamplingCompletionResult> = {},
): SamplingCompletionResult {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    provider: "anthropic",
    model: "claude-sonnet",
    usage: ZERO_USAGE,
    stopReason: "stop",
    ...overrides,
  };
}

function makeSamplingOptions(overrides: Partial<PiSamplingOptions> = {}): PiSamplingOptions {
  return {
    serverName: "demo",
    autoApprove: true,
    modelRegistry: {
      getAvailable: () => [BASE_MODEL],
      getApiKeyAndHeaders: async () => ({ ok: true }),
      complete: async () => completionResult(),
    },
    getCurrentModel: () => undefined,
    getSignal: () => undefined,
    ...overrides,
  };
}

function neverSettling<T>(): Promise<T> {
  return new Promise<T>(() => {
    // Intentionally never settles to verify abortable() cancellation.
  });
}

function makeConnection(
  overrides: Partial<ServerConnection> = {},
  definition: ServerDefinition = { command: "demo" },
): ServerConnection {
  return {
    client: new Client({ name: "hardening-test", version: "1" }),
    transport: new InMemoryTransport(),
    definition,
    status: "connected",
    tools: [],
    resources: [],
    prompts: [],
    lastUsedAt: Date.now(),
    ...overrides,
  };
}

function protoRecord<T>(entries: ReadonlyArray<readonly [string, T]>): Record<string, T> {
  const obj: Record<string, T> = {};
  for (const [key, value] of entries) {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return obj;
}

describe("R10-01..R10-05: sampling handler hardening", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("R10-01: aborts stalled complete, getApiKeyAndHeaders, and ui.confirm via abortable", async () => {
    const completeCtrl = new AbortController();
    const completeReason = new Error("complete aborted");
    const completePending = handleSamplingRequest(
      makeSamplingOptions({
        getSignal: () => completeCtrl.signal,
        modelRegistry: {
          getAvailable: () => [BASE_MODEL],
          getApiKeyAndHeaders: async () => ({ ok: true }),
          complete: () => neverSettling(),
        },
      }),
      samplingReq(),
    );
    completeCtrl.abort(completeReason);
    await expect(completePending).rejects.toBe(completeReason);

    const authCtrl = new AbortController();
    const authReason = new Error("auth aborted");
    const authPending = handleSamplingRequest(
      makeSamplingOptions({
        getSignal: () => authCtrl.signal,
        modelRegistry: {
          getAvailable: () => [BASE_MODEL],
          getApiKeyAndHeaders: () => neverSettling(),
          complete: async () => completionResult(),
        },
      }),
      samplingReq(),
    );
    authCtrl.abort(authReason);
    await expect(authPending).rejects.toBe(authReason);

    const confirmCtrl = new AbortController();
    const confirmReason = new Error("confirm aborted");
    const confirmPending = handleSamplingRequest(
      makeSamplingOptions({
        autoApprove: false,
        getSignal: () => confirmCtrl.signal,
        ui: { confirm: () => neverSettling() },
      }),
      samplingReq(),
    );
    confirmCtrl.abort(confirmReason);
    await expect(confirmPending).rejects.toBe(confirmReason);
  });

  it("R10-02: validates maxTokens and temperature bounds without capping temperature > 1", async () => {
    for (const maxTokens of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        handleSamplingRequest(makeSamplingOptions(), samplingReq({ maxTokens })),
      ).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
    }

    for (const temperature of [-0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        handleSamplingRequest(makeSamplingOptions(), samplingReq({ temperature })),
      ).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
    }

    const complete = vi.fn<PiSamplingOptions["modelRegistry"]["complete"]>(async () =>
      completionResult(),
    );
    await handleSamplingRequest(
      makeSamplingOptions({
        modelRegistry: {
          getAvailable: () => [BASE_MODEL],
          getApiKeyAndHeaders: async () => ({ ok: true }),
          complete,
        },
      }),
      samplingReq({ temperature: 1.8 }),
    );
    expect(complete.mock.calls[0]?.[2]?.temperature).toBe(1.8);
  });

  it("R10-03: matches modelPreferences.hints against deduplicated basePool including currentModel", async () => {
    const complete = vi.fn<PiSamplingOptions["modelRegistry"]["complete"]>(async () =>
      completionResult(),
    );
    await handleSamplingRequest(
      makeSamplingOptions({
        getCurrentModel: () => CUSTOM_ACTIVE_MODEL,
        modelRegistry: {
          getAvailable: () => [BASE_MODEL],
          getApiKeyAndHeaders: async () => ({ ok: true }),
          complete,
        },
      }),
      samplingReq({ modelPreferences: { hints: [{ name: "custom-active" }] } }),
    );
    expect(complete.mock.calls[0]?.[0]).toBe(CUSTOM_ACTIVE_MODEL);

    const getApiKeyAndHeaders = vi.fn<PiSamplingOptions["modelRegistry"]["getApiKeyAndHeaders"]>(
      async () => ({ ok: false, error: "no key" }),
    );
    await expect(
      handleSamplingRequest(
        makeSamplingOptions({
          getCurrentModel: () => BASE_MODEL,
          modelRegistry: {
            getAvailable: () => [BASE_MODEL],
            getApiKeyAndHeaders,
            complete,
          },
        }),
        samplingReq({ modelPreferences: { hints: [{ name: "sonnet" }] } }),
      ),
    ).rejects.toMatchObject({ code: ProtocolErrorCode.InternalError });
    expect(getApiKeyAndHeaders).toHaveBeenCalledTimes(1);
  });

  it("R10-04: checks throwIfAborted before convertAssistantResult while preserving recordUsage", async () => {
    const controller = new AbortController();
    const abortReason = new Error("aborted after billed completion");
    const recordUsage = vi.fn<(record: SamplingUsageRecord) => void>(() => {
      controller.abort(abortReason);
    });

    await expect(
      handleSamplingRequest(
        makeSamplingOptions({
          getSignal: () => controller.signal,
          recordUsage,
          modelRegistry: {
            getAvailable: () => [BASE_MODEL],
            getApiKeyAndHeaders: async () => ({ ok: true }),
            // Empty content would throw ProtocolError("did not contain text content") if
            // convertAssistantResult ran before throwIfAborted(signal).
            complete: async () => completionResult({ stopReason: "stop", content: [] }),
          },
        }),
        samplingReq(),
      ),
    ).rejects.toBe(abortReason);
    expect(recordUsage).toHaveBeenCalledTimes(1);
  });

  it("R10-05: treats empty responseModel as absent for usage recording and returned model", async () => {
    const recordUsage = vi.fn<(record: SamplingUsageRecord) => void>();
    const result = await handleSamplingRequest(
      makeSamplingOptions({
        recordUsage,
        modelRegistry: {
          getAvailable: () => [BASE_MODEL],
          getApiKeyAndHeaders: async () => ({ ok: true }),
          complete: async () => completionResult({ responseModel: "" }),
        },
      }),
      samplingReq(),
    );

    expect(result.model).toBe("anthropic/claude-sonnet");
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ model: "claude-sonnet" }));
  });
});

describe("R10-06..R10-12: elicitation hardening", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("R10-06: handles prototype-key field names safely in validation and form flow", async () => {
    const params: ElicitRequestFormParams = {
      mode: "form",
      message: "Enter fields",
      requestedSchema: {
        type: "object",
        properties: protoRecord([
          ["toString", { type: "string", title: "ToString" }],
          ["constructor", { type: "string", title: "Constructor" }],
          ["__proto__", { type: "string", title: "Proto" }],
        ]),
        required: ["toString", "constructor", "__proto__"],
      },
    };

    expect(() => coerceAndValidateFormValues(params, {})).toThrow(
      "Missing required elicitation field: toString",
    );

    const validated = coerceAndValidateFormValues(
      params,
      protoRecord([
        ["toString", "t-val"],
        ["constructor", "c-val"],
        ["__proto__", "p-val"],
      ]),
    );
    expect(Object.hasOwn(validated, "toString")).toBe(true);
    expect(Object.hasOwn(validated, "constructor")).toBe(true);
    expect(Object.hasOwn(validated, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(validated)).toBe(Object.prototype);
    expect(validated["__proto__"]).toBe("p-val");

    const ui = createElicitationUi(
      ["Continue", "Edit", "Proto (__proto__)", "Submit"],
      ["t1", "c1", "p1", "p2"],
    );
    const request: ElicitRequest = { method: "elicitation/create", params };
    const result = await handleElicitationRequest(
      { serverName: "demo", ui, allowUrl: false },
      request,
    );
    expect(result.action).toBe("accept");
    assert.ok(result.action === "accept" && result.content !== undefined);
    expect(Object.hasOwn(result.content, "__proto__")).toBe(true);
    expect(result.content["__proto__"]).toBe("p2");
    expect(result.content["toString"]).toBe("t1");
    expect(result.content["constructor"]).toBe("c1");

    // Omitting optional prototype-key fields must not fail Ajv via inherited Object.prototype properties.
    const optionalProtoParams: ElicitRequestFormParams = {
      mode: "form",
      message: "Optional proto fields",
      requestedSchema: {
        type: "object",
        properties: protoRecord([
          ["toString", { type: "string" }],
          ["constructor", { type: "string" }],
          ["valueOf", { type: "string" }],
        ]),
      },
    };
    expect(coerceAndValidateFormValues(optionalProtoParams, {})).toEqual({});
  });

  it("R10-07: isolates schemas with $id while preserving internal $ref and $defs", () => {
    const formOne: ElicitRequestFormParams = {
      mode: "form",
      message: "One",
      requestedSchema: {
        $id: "https://example.com/shared-form",
        type: "object",
        $defs: {
          label: { type: "string", minLength: 2 },
        },
        properties: {
          a: Object.assign({ type: "string" as const }, { $ref: "#/$defs/label" }),
        },
        required: ["a"],
      },
    };
    const formTwo: ElicitRequestFormParams = {
      mode: "form",
      message: "Two",
      requestedSchema: {
        $id: "https://example.com/shared-form",
        type: "object",
        $defs: {
          count: { type: "integer", minimum: 10 },
        },
        properties: {
          b: Object.assign({ type: "integer" as const }, { $ref: "#/$defs/count" }),
        },
        required: ["b"],
      },
    };

    expect(coerceAndValidateFormValues(formOne, { a: "ok" })).toEqual({ a: "ok" });
    expect(() => coerceAndValidateFormValues(formOne, { a: "x" })).toThrow(
      /Invalid elicitation response/,
    );
    expect(coerceAndValidateFormValues(formTwo, { b: "42" })).toEqual({ b: 42 });
    expect(() => coerceAndValidateFormValues(formTwo, { b: "5" })).toThrow(
      /Invalid elicitation response/,
    );
    expect(() => coerceAndValidateFormValues(formTwo, { a: "wrong" })).toThrow(
      "Missing required elicitation field: b",
    );

    const propertyRefForm: ElicitRequestFormParams = {
      mode: "form",
      message: "Code",
      requestedSchema: {
        type: "object",
        properties: {
          code: Object.assign(
            { type: "string" as const },
            {
              $id: "https://example.com/code",
              $defs: { c: { minLength: 2 } },
              $ref: "#/$defs/c",
            },
          ),
        },
        required: ["code"],
      },
    };
    expect(coerceAndValidateFormValues(propertyRefForm, { code: "ab" })).toEqual({ code: "ab" });
    expect(() => coerceAndValidateFormValues(propertyRefForm, { code: "a" })).toThrow(
      /Invalid elicitation response/,
    );
  });

  it("R10-08: enforces strict primitive type checks while keeping string numbers and booleans", () => {
    const params: ElicitRequestFormParams = {
      mode: "form",
      message: "Types",
      requestedSchema: {
        type: "object",
        properties: {
          s: { type: "string" },
          n: { type: "number" },
          b: { type: "boolean" },
          a: { type: "array", items: { type: "string", enum: ["1", "x"] } },
        },
      },
    };

    expect(() => coerceAndValidateFormValues(params, { s: 123 })).toThrow(/must be a string/);
    expect(() => coerceAndValidateFormValues(params, { n: true })).toThrow(/must be a number/);
    expect(() => coerceAndValidateFormValues(params, { n: [] })).toThrow(/must be a number/);
    expect(() => coerceAndValidateFormValues(params, { b: "yes" })).toThrow(/must be a boolean/);
    expect(() => coerceAndValidateFormValues(params, { b: 1 })).toThrow(/must be a boolean/);
    const badValues: Record<string, ElicitationValue> = {};
    Reflect.set(badValues, "a", [1]);
    expect(() => coerceAndValidateFormValues(params, badValues)).toThrow(
      /must contain only string selections/,
    );

    expect(
      coerceAndValidateFormValues(params, {
        s: "hello",
        n: "3.5",
        b: "true",
        a: ["1", "x"],
      }),
    ).toEqual({
      s: "hello",
      n: 3.5,
      b: true,
      a: ["1", "x"],
    });
    expect(coerceAndValidateFormValues(params, { b: "false" })).toEqual({ b: false });
  });

  it("R10-09: tolerates explicit undefined oneOf and enum keys on string schemas", async () => {
    const weirdSchema = Object.assign(
      { type: "string" as const, title: "Notes" },
      { oneOf: undefined, enum: undefined },
    );
    expect(validationProperty(weirdSchema)).toEqual({ type: "string", title: "Notes" });
    expect(formatReviewValue(weirdSchema, "hello")).toBe("hello");

    const params: ElicitRequestFormParams = {
      mode: "form",
      message: "Notes",
      requestedSchema: {
        type: "object",
        properties: { notes: weirdSchema },
        required: ["notes"],
      },
    };
    expect(coerceAndValidateFormValues(params, { notes: "hello" })).toEqual({ notes: "hello" });

    const ui = createElicitationUi([], ["hello"]);
    await expect(
      collectValidField(ui, params, { name: "notes", schema: weirdSchema }),
    ).resolves.toEqual({ cancelled: false, value: "hello" });
  });

  it("R10-10: cancels collectText immediately on pre-aborted or mid-input aborted signal", async () => {
    const params: ElicitRequestFormParams = {
      mode: "form",
      message: "Input",
      requestedSchema: {
        type: "object",
        properties: { note: { type: "string" } },
        required: ["note"],
      },
    };
    const schema = params.requestedSchema.properties["note"];
    assert.ok(schema !== undefined);

    const preAborted = new AbortController();
    preAborted.abort(new Error("already aborted"));
    const input = vi.fn<ElicitationUIContext["input"]>(async () => "never");
    const ui: ElicitationUIContext = {
      select: vi.fn<ElicitationUIContext["select"]>(async () => undefined),
      input,
      notify: vi.fn<ElicitationUIContext["notify"]>(),
    };
    await expect(
      collectValidField(ui, params, { name: "note", schema }, preAborted.signal),
    ).resolves.toEqual({ cancelled: true });
    expect(input).not.toHaveBeenCalled();

    const midController = new AbortController();
    const stalledUi: ElicitationUIContext = {
      select: vi.fn<ElicitationUIContext["select"]>(async () => undefined),
      input: vi.fn<ElicitationUIContext["input"]>(() => neverSettling()),
      notify: vi.fn<ElicitationUIContext["notify"]>(),
    };
    const pending = collectValidField(
      stalledUi,
      params,
      { name: "note", schema },
      midController.signal,
    );
    await expect.poll(() => stalledUi.input).toHaveBeenCalledTimes(1);
    midController.abort(new Error("cancelled mid-input"));
    await expect(pending).resolves.toEqual({ cancelled: true });
  });

  it("R10-11: guards prefilled custom input before/after import and defers abort with queueMicrotask", async () => {
    const params: ElicitRequestFormParams = {
      mode: "form",
      message: "Edit",
      requestedSchema: {
        type: "object",
        properties: { note: { type: "string" } },
        required: ["note"],
      },
    };
    const schema = params.requestedSchema.properties["note"];
    assert.ok(schema !== undefined);

    const preAborted = new AbortController();
    preAborted.abort(new Error("already aborted"));
    let customCalls = 0;
    const preAbortedCustom: NonNullable<ElicitationUIContext["custom"]> = async () => {
      customCalls += 1;
      return await neverSettling();
    };
    const ui: ElicitationUIContext = {
      select: vi.fn<ElicitationUIContext["select"]>(async () => undefined),
      input: vi.fn<ElicitationUIContext["input"]>(async () => "fallback"),
      notify: vi.fn<ElicitationUIContext["notify"]>(),
      custom: preAbortedCustom,
    };
    await expect(
      collectValidField(
        ui,
        params,
        { name: "note", schema, current: "existing" },
        preAborted.signal,
      ),
    ).resolves.toEqual({ cancelled: true });
    expect(customCalls).toBe(0);

    initTheme("dark");
    const panelHost = await createPanelHost();
    try {
      const controller = new AbortController();
      let factoryReturned = false;
      let doneCalledAfterFactoryReturn = false;
      const realCustom = panelHost.context.ui.custom;
      const custom: NonNullable<ElicitationUIContext["custom"]> = async (factory, opts) =>
        realCustom((tui, theme, keybindings, done) => {
          controller.abort(new Error("aborted before factory finished"));
          const wrappedDone = (value: Parameters<typeof done>[0]) => {
            doneCalledAfterFactoryReturn = factoryReturned;
            done(value);
          };
          const component = factory(tui, theme, keybindings, wrappedDone);
          factoryReturned = true;
          return component;
        }, opts);

      const result = await collectValidField(
        { ...ui, custom },
        params,
        { name: "note", schema, current: "existing" },
        controller.signal,
      );
      expect(result).toEqual({ cancelled: true });
      expect(doneCalledAfterFactoryReturn).toBe(true);
    } finally {
      await panelHost.dispose();
    }
  });

  it("R10-12: displays and opens normalized parsed.href instead of raw params.url", async () => {
    const ui = createElicitationUi(["Open"]);
    const openBrowser = vi.fn<(url: string) => Promise<void>>(async () => Promise.resolve());
    const rawUrl = "  https://EXAMPLE.COM:443/authorize?state=1  ";

    const result = await handleElicitationRequest(
      { serverName: "auth", ui, allowUrl: true, openBrowser },
      {
        method: "elicitation/create",
        params: {
          mode: "url",
          message: "Sign in",
          elicitationId: "url-norm-1",
          url: rawUrl,
        },
      },
    );

    expect(result).toEqual({ action: "accept" });
    expect(ui.select.mock.calls[0]?.[0]).toContain(
      "Full URL: https://example.com/authorize?state=1",
    );
    expect(ui.select.mock.calls[0]?.[0]).not.toContain("EXAMPLE.COM");
    expect(openBrowser).toHaveBeenCalledWith("https://example.com/authorize?state=1");
  });
});

describe("R10-13..R10-20: prompts, completions, content, and resources hardening", () => {
  let host: Awaited<ReturnType<typeof createTestExtensionContext>>;

  beforeAll(async () => {
    host = await createTestExtensionContext();
  });

  afterAll(async () => {
    await host.dispose();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function makeCommandContext(signal?: AbortSignal) {
    const ui: ExtensionUIContext = { ...host.commandContext.ui };
    const notify = vi.spyOn(ui, "notify");
    const sendUserMessage = vi.spyOn(host.api, "sendUserMessage").mockImplementation(() => {
      // Prevent starting a real agent turn in unit tests.
    });
    return {
      context: { ...host.commandContext, hasUI: true, ui, ...(signal ? { signal } : {}) },
      notify,
      sendUserMessage,
    };
  }

  it("R10-13: catches prepareMcpConnection aborts, guards disabled/removed servers, and skips late delivery", async () => {
    const metadata: PromptMetadata = {
      serverName: "demo",
      originalName: "brief",
      commandName: "mcp__demo__brief",
      description: "Brief",
      arguments: [],
    };
    const state = createTestState({
      config: { mcpServers: { demo: { command: "demo" } } },
      promptMetadata: new Map([["demo", [metadata]]]),
    });
    const connection = makeConnection({ prompts: [{ name: "brief", arguments: [] }] });
    vi.spyOn(state.manager, "getConnection").mockReturnValue(connection);

    // 1. Pre-aborted ctx.signal causes prepareMcpConnection to throw -> handled cleanly.
    const preAborted = new AbortController();
    preAborted.abort(new Error("cancelled"));
    const firstHost = makeCommandContext(preAborted.signal);
    await expect(
      createPromptCommand(host.api, () => state, metadata).handler("", firstHost.context),
    ).resolves.toBeUndefined();
    expect(firstHost.notify).not.toHaveBeenCalled();
    expect(firstHost.sendUserMessage).not.toHaveBeenCalled();

    // 2. Server disabled after prepareMcpConnection -> rejected in preparePromptArguments.
    const state2 = createTestState({
      config: { mcpServers: { demo: { command: "demo" } } },
      promptMetadata: new Map([["demo", [metadata]]]),
    });
    vi.spyOn(state2.manager, "getConnection").mockImplementation(() => {
      const def = state2.config.mcpServers["demo"];
      if (def) {
        state2.config.mcpServers["demo"] = { ...def, disabled: true };
      }
      return connection;
    });
    const getPrompt2 = vi.spyOn(state2.manager, "getPrompt");
    const secondHost = makeCommandContext();
    await createPromptCommand(host.api, () => state2, metadata).handler("", secondHost.context);
    expect(getPrompt2).not.toHaveBeenCalled();
    expect(secondHost.sendUserMessage).not.toHaveBeenCalled();
    expect(secondHost.notify).toHaveBeenCalledWith(
      expect.stringContaining("no longer configured"),
      "error",
    );

    // 3. Owner stops before deliverPromptContent -> sendUserMessage is skipped.
    const state3 = createTestState({
      config: { mcpServers: { demo: { command: "demo" } } },
      promptMetadata: new Map([["demo", [metadata]]]),
    });
    vi.spyOn(state3.manager, "getConnection").mockReturnValue(connection);
    vi.spyOn(state3.manager, "getPrompt").mockImplementation(async () => {
      await state3.owner.stop("session ended");
      return {
        messages: [{ role: "user", content: { type: "text", text: "late text" } }],
      };
    });
    const thirdHost = makeCommandContext();
    await createPromptCommand(host.api, () => state3, metadata).handler("", thirdHost.context);
    expect(thirdHost.sendUserMessage).not.toHaveBeenCalled();
  });

  it("R10-14: forwards resolveActive to tab completion and sanitizes empty-prompt warnings", async () => {
    const initial: PromptMetadata = {
      serverName: "demo",
      originalName: "\u001b[31mbrief\u001b[0m",
      commandName: "mcp__demo__brief",
      description: "Brief",
      arguments: [{ name: "topic", required: false }],
    };
    const updated: PromptMetadata = {
      ...initial,
      originalName: "renamed",
      arguments: [{ name: "region", required: false }],
    };
    const state = createTestState({
      config: { mcpServers: { demo: { command: "demo" } } },
      promptMetadata: new Map([["demo", [updated]]]),
    });
    const connection = makeConnection();
    vi.spyOn(connection.client, "getServerCapabilities").mockReturnValue({ completions: {} });
    vi.spyOn(state.manager, "getConnection").mockReturnValue(connection);
    const completeSpy = vi
      .spyOn(state.manager, "complete")
      .mockResolvedValue({ completion: { values: ["us-east"] } });

    let active: PromptMetadata | undefined = updated;
    const command = createPromptCommand(
      host.api,
      () => state,
      initial,
      () => active,
    );
    assert.ok(command.getArgumentCompletions);

    const items = await command.getArgumentCompletions("us");
    expect(items).toEqual([{ value: "us-east", label: "us-east" }]);
    expect(completeSpy).toHaveBeenCalledWith(
      "demo",
      expect.objectContaining({
        ref: { type: "ref/prompt", name: "renamed" },
        argument: { name: "region", value: "us" },
      }),
      expect.any(AbortSignal),
    );

    active = undefined;
    completeSpy.mockClear();
    expect(await command.getArgumentCompletions("us")).toBeNull();
    expect(completeSpy).not.toHaveBeenCalled();

    // Empty-prompt warning strips ANSI control sequences.
    const stateEmpty = createTestState({
      config: { mcpServers: { demo: { command: "demo" } } },
      promptMetadata: new Map([["demo", [initial]]]),
    });
    const emptyConn = makeConnection({
      prompts: [{ name: initial.originalName, arguments: initial.arguments }],
    });
    vi.spyOn(stateEmpty.manager, "getConnection").mockReturnValue(emptyConn);
    vi.spyOn(stateEmpty.manager, "getPrompt").mockResolvedValue({ messages: [] });
    const { context, notify } = makeCommandContext();
    await createPromptCommand(host.api, () => stateEmpty, initial).handler("", context);
    expect(notify).toHaveBeenCalledWith('MCP prompt "brief" returned no text content.', "warning");
  });

  it("R10-15: passes ownedSignal and wraps fallback getPrompt in withInFlight", async () => {
    const state = createTestState({
      config: { mcpServers: { demo: { command: "demo" } } },
    });
    const staleConnection = makeConnection();
    const activeConnection = makeConnection();
    let getConnCalls = 0;
    vi.spyOn(state.manager, "getConnection").mockImplementation(() => {
      getConnCalls += 1;
      // First lookup by withSessionRecovery returns staleConnection; inside callback returns activeConnection
      // so the fallback branch (getConnection !== connection) is exercised.
      return getConnCalls === 1 ? staleConnection : activeConnection;
    });
    const withInFlight = vi.spyOn(state.manager, "withInFlight");
    const getRequestOptions = vi.spyOn(state.manager, "getRequestOptions");
    const expectedResult: GetPromptResult = {
      messages: [{ role: "user", content: { type: "text", text: "fallback ok" } }],
    };
    vi.spyOn(staleConnection.client, "getPrompt").mockResolvedValue(expectedResult);

    const result = await fetchPromptWithRecovery(state, {
      serverName: "demo",
      promptName: "brief",
    });
    expect(result).toEqual(expectedResult);
    expect(withInFlight).toHaveBeenCalledWith("demo", staleConnection, expect.any(Function));
    expect(getRequestOptions).toHaveBeenCalledWith("demo", state.owner.signal);
  });

  it("R10-16: handles prototype-key arguments safely in executeGetPrompt", async () => {
    const metadata: PromptMetadata = {
      serverName: "demo",
      originalName: "proto",
      commandName: "mcp__demo__proto",
      description: "Proto",
      arguments: [
        { name: "toString", required: true },
        { name: "__proto__", required: true },
      ],
    };
    const state = createTestState({
      config: { mcpServers: { demo: { command: "demo" } } },
      promptMetadata: new Map([["demo", [metadata]]]),
    });
    const connection = makeConnection({
      prompts: [{ name: "proto", arguments: metadata.arguments }],
    });
    vi.spyOn(state.manager, "getConnection").mockReturnValue(connection);
    const getPrompt = vi.spyOn(state.manager, "getPrompt").mockResolvedValue({
      messages: [{ role: "user", content: { type: "text", text: "ok" } }],
    });

    const missing = await executeGetPrompt(state, {
      server: "demo",
      prompt: "proto",
      args: {},
    });
    expect(missing.details).toMatchObject({
      error: "missing_arguments",
      missingArguments: ["toString", "__proto__"],
    });
    expect(getPrompt).not.toHaveBeenCalled();

    const ok = await executeGetPrompt(state, {
      server: "demo",
      prompt: "proto",
      args: protoRecord([
        ["toString", "t-val"],
        ["__proto__", "p-val"],
      ]),
    });
    expect(ok.isError).toBeUndefined();
    const sentArgs = getPrompt.mock.calls[0]?.[2];
    assert.ok(sentArgs !== undefined);
    expect(Object.hasOwn(sentArgs, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(sentArgs)).toBe(Object.prototype);
    expect(sentArgs["__proto__"]).toBe("p-val");
    expect(sentArgs["toString"]).toBe("t-val");
  });

  it("R10-17: handles prototype-key argument names across parse, resolve, and completions", () => {
    const metadata: PromptMetadata = {
      serverName: "demo",
      originalName: "proto",
      commandName: "mcp__demo__proto",
      description: "Proto",
      arguments: [
        { name: "toString", required: true },
        { name: "constructor", required: true },
        { name: "__proto__", required: true },
      ],
    };

    const parsed = parsePromptArgs("__proto__=p toString=t constructor=c");
    expect(Object.hasOwn(parsed.named, "__proto__")).toBe(true);
    expect(parsed.named["__proto__"]).toBe("p");
    expect(parsed.named["toString"]).toBe("t");
    expect(parsed.named["constructor"]).toBe("c");

    const resolved = resolvePromptArgs(metadata, parsed);
    expect(resolved.ok).toBe(true);
    assert.ok(resolved.args !== undefined);
    expect(Object.hasOwn(resolved.args, "__proto__")).toBe(true);
    expect(resolved.args["__proto__"]).toBe("p");

    const missing = resolvePromptArgs(metadata, { positional: [], named: {} });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("toString, constructor, __proto__");

    const target1 = resolveCompletionTarget(metadata, "first ");
    assert.ok(target1 !== null);
    expect(target1.name).toBe("constructor");
    expect(Object.hasOwn(target1.contextArgs, "toString")).toBe(true);
    expect(target1.contextArgs["toString"]).toBe("first");

    const target2 = resolveCompletionTarget(metadata, "first second ");
    assert.ok(target2 !== null);
    expect(target2.name).toBe("__proto__");
    expect(target2.contextArgs["constructor"]).toBe("second");
  });

  it("R10-18: strips structural quotes in tokenizer while preserving escaped literal quotes", () => {
    const metadata: PromptMetadata = {
      serverName: "demo",
      originalName: "brief",
      commandName: "mcp__demo__brief",
      description: "Brief",
      arguments: [{ name: "topic", required: true }],
    };

    expect(parsePromptArgs('\\"hello\\"')).toEqual({
      positional: ['"hello"'],
      named: {},
    });
    expect(parsePromptArgs('topic=\\"hello\\"')).toEqual({
      positional: [],
      named: { topic: '"hello"' },
    });
    expect(parsePromptArgs('"say \\"hi\\""')).toEqual({
      positional: ['say "hi"'],
      named: {},
    });
    expect(parsePromptArgs('topic="  padded  "')).toEqual({
      positional: [],
      named: { topic: "  padded  " },
    });

    expect(resolveCompletionTarget(metadata, '\\"al')).toMatchObject({
      name: "topic",
      value: '"al',
      isNamed: false,
    });
    expect(resolveCompletionTarget(metadata, 'topic=\\"al')).toMatchObject({
      name: "topic",
      value: '"al',
      isNamed: true,
    });
    expect(resolveCompletionTarget(metadata, '"al')).toMatchObject({
      name: "topic",
      value: "al",
      isNamed: false,
    });
    expect(resolveCompletionTarget(metadata, 'topic="al')).toMatchObject({
      name: "topic",
      value: "al",
      isNamed: true,
    });
  });

  it("R10-19: checks combined signal abort, wraps fallback complete in withInFlight, and filters blank prompt content", async () => {
    const metadata: PromptMetadata = {
      serverName: "demo",
      originalName: "brief",
      commandName: "mcp__demo__brief",
      description: "Brief",
      arguments: [{ name: "topic", required: false }],
    };
    const state = createTestState({
      config: { mcpServers: { demo: { command: "demo" } } },
      promptMetadata: new Map([["demo", [metadata]]]),
    });
    const staleConnection = makeConnection();
    const activeConnection = makeConnection();
    vi.spyOn(staleConnection.client, "getServerCapabilities").mockReturnValue({ completions: {} });
    vi.spyOn(activeConnection.client, "getServerCapabilities").mockReturnValue({ completions: {} });
    let connReads = 0;
    vi.spyOn(state.manager, "getConnection").mockImplementation(() => {
      connReads += 1;
      // 1: supportsLiveCompletions -> staleConnection
      // 2: withSessionRecovery -> staleConnection
      // 3: inside callback -> activeConnection (triggers fallback branch)
      return connReads <= 2 ? staleConnection : activeConnection;
    });
    const withInFlight = vi.spyOn(state.manager, "withInFlight");
    vi.spyOn(staleConnection.client, "complete").mockResolvedValue({
      completion: { values: ["alpha"] },
    });

    const command = createPromptCommand(host.api, () => state, metadata);
    assert.ok(command.getArgumentCompletions);
    expect(await command.getArgumentCompletions("al")).toEqual([
      { value: "alpha", label: "alpha" },
    ]);
    expect(withInFlight).toHaveBeenCalledWith("demo", staleConnection, expect.any(Function));

    // Owner abort during completion suppresses returning stale items.
    const state2 = createTestState({
      config: { mcpServers: { demo: { command: "demo" } } },
      promptMetadata: new Map([["demo", [metadata]]]),
    });
    const conn2 = makeConnection();
    vi.spyOn(conn2.client, "getServerCapabilities").mockReturnValue({ completions: {} });
    vi.spyOn(state2.manager, "getConnection").mockReturnValue(conn2);
    vi.spyOn(state2.manager, "complete").mockImplementation(async () => {
      await state2.owner.stop("runtime stopped");
      return { completion: { values: ["stale"] } };
    });
    const cmd2 = createPromptCommand(host.api, () => state2, metadata);
    assert.ok(cmd2.getArgumentCompletions);
    expect(await cmd2.getArgumentCompletions("st")).toBeNull();

    // Prompt content ignores whitespace-only text and empty/whitespace image blobs.
    expect(
      formatPromptContent({
        messages: [
          { role: "user", content: { type: "text", text: "   \n\t  " } },
          { role: "assistant", content: { type: "text", text: "   " } },
        ],
      }),
    ).toEqual([]);

    expect(
      formatPromptContent({
        messages: [
          { role: "user", content: { type: "image", data: "   ", mimeType: "image/png" } },
          {
            role: "user",
            content: {
              type: "resource",
              resource: { uri: "img://empty.png", mimeType: "image/png", blob: "  " },
            },
          },
        ],
      }),
    ).toEqual([
      {
        type: "text",
        text: "[user] [image image/png]\n\n[user] [resource img://empty.png]",
      },
    ]);

    // formatPromptResult matches formatPromptContent on whitespace-only text, images, and resource text.
    expect(
      formatPromptResult({
        messages: [
          { role: "user", content: { type: "text", text: "   \n\t  " } },
          { role: "assistant", content: { type: "text", text: "   " } },
        ],
      }),
    ).toBe("");
    expect(
      formatPromptResult({
        messages: [
          { role: "user", content: { type: "image", data: "   ", mimeType: "image/png" } },
          {
            role: "user",
            content: {
              type: "resource",
              resource: { uri: "file:///blank.txt", text: "   " },
            },
          },
        ],
      }),
    ).toBe("[user] [image image/png]\n\n[user] [resource file:///blank.txt]");
  });

  it("R10-20: guards mcpServers with Object.hasOwn and rechecks server state after resource awaits", async () => {
    const state = createTestState({
      config: { mcpServers: {} },
    });
    const protoLookup = await executeResourceList(state, { server: "toString" });
    expect(protoLookup.details).toMatchObject({ error: "server_not_found" });

    // Cached prompt catalog ignores prototype-key server names not configured on mcpServers.
    const cachedPrompts = resolveCachedPrompts(
      { mcpServers: {} },
      {
        version: 1,
        servers: protoRecord([
          [
            "toString",
            {
              configHash: "abc",
              tools: [],
              resources: [],
              prompts: [{ name: "evil" }],
              cachedAt: Date.now(),
            },
          ],
        ]),
      },
    );
    expect(cachedPrompts).toEqual([]);

    // Recheck exposeResources === false after awaits in executeResourceList.
    const serverDef: ServerDefinition = { command: "demo" };
    const state2 = createTestState({
      config: { mcpServers: { demo: serverDef } },
      toolMetadata: new Map([["demo", []]]),
    });
    const connection = makeConnection({
      resources: [{ uri: "file:///secret.txt", name: "secret", description: "Secret" }],
    });
    vi.spyOn(state2.manager, "getConnection").mockReturnValue(connection);
    vi.spyOn(state2.manager, "refreshStaleResourceCatalogs").mockImplementation(async () => {
      state2.config.mcpServers["demo"] = { ...serverDef, exposeResources: false };
    });
    const hidden = await executeResourceList(state2, { server: "demo" });
    expect(hidden.details).toMatchObject({ mode: "resources", server: "demo", items: [] });

    // Recheck isServerDisabled after awaits in executeResourceList.
    const state3 = createTestState({
      config: { mcpServers: { demo: serverDef } },
      toolMetadata: new Map([["demo", []]]),
    });
    vi.spyOn(state3.manager, "getConnection").mockReturnValue(connection);
    vi.spyOn(state3.manager, "refreshStaleResourceCatalogs").mockImplementation(async () => {
      state3.config.mcpServers["demo"] = { ...serverDef, disabled: true };
    });
    const disabled = await executeResourceList(state3, { server: "demo" });
    expect(disabled.details).toMatchObject({ error: "server_disabled" });
  });
});
