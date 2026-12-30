import { sanitizeTerminalDisplayText, sanitizeTerminalText, truncateAtWord } from "./utils.ts";
import { abortable, throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import {
  ProtocolError,
  ProtocolErrorCode,
  type Client,
  type CreateMessageRequest,
  type CreateMessageResult,
  type ModelPreferences,
  type SamplingMessage,
  type SamplingMessageContentBlock,
} from "@modelcontextprotocol/client";

export interface SamplingDialogOptions {
  signal?: AbortSignal;
  timeout?: number;
}

export interface SamplingUIContext {
  confirm: (title: string, message: string, opts?: SamplingDialogOptions) => Promise<boolean>;
}

export interface SamplingModel {
  readonly id: string;
  readonly name: string;
  readonly api: string;
  readonly provider: string;
  readonly reasoning: boolean;
  readonly contextWindow: number;
  readonly cost: {
    readonly input: number;
    readonly output: number;
  };
  readonly compat?: object | undefined;
}

export interface SamplingUsageCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  totalFromProvider?: boolean;
}

export interface SamplingUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: SamplingUsageCost;
}

export interface SamplingUsageRecord {
  kind: "mcp_sampling";
  provider: string;
  model: string;
  usage: SamplingUsage;
  note?: string;
}

export interface SamplingTextContent {
  type: "text";
  text: string;
}

export interface SamplingUserMessage {
  role: "user";
  content: SamplingTextContent[];
  timestamp: number;
}

export interface SamplingAssistantInputMessage {
  role: "assistant";
  content: SamplingTextContent[];
  api: string;
  provider: string;
  model: string;
  usage: SamplingUsage;
  stopReason: "stop";
  timestamp: number;
}

export type SamplingContextMessage = SamplingUserMessage | SamplingAssistantInputMessage;

export interface SamplingCompletionContext {
  systemPrompt?: string;
  messages: SamplingContextMessage[];
}

export interface SamplingCompletionOptions {
  maxTokens?: number;
  temperature?: number;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

export type SamplingResultContentBlock =
  | SamplingTextContent
  | { readonly type: "thinking"; readonly thinking?: string }
  | { readonly type: string };

export interface SamplingCompletionResult {
  readonly role: "assistant";
  readonly content: readonly SamplingResultContentBlock[];
  readonly provider: string;
  readonly model: string;
  readonly responseModel?: string;
  readonly usage: SamplingUsage;
  readonly stopReason: "stop" | "length" | "toolUse" | "error" | "aborted" | (string & {});
  readonly errorMessage?: string;
}

export type SamplingModelAuth =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface SamplingModelRegistry<TModel extends SamplingModel = SamplingModel> {
  getAvailable: () => readonly TModel[];
  getApiKeyAndHeaders: (model: TModel) => Promise<SamplingModelAuth>;
  complete: (
    model: TModel,
    context: SamplingCompletionContext,
    options?: SamplingCompletionOptions,
  ) => Promise<SamplingCompletionResult>;
}

export interface SamplingHandlerOptions<TModel extends SamplingModel = SamplingModel> {
  serverName: string;
  autoApprove: boolean;
  ui?: SamplingUIContext;
  modelRegistry: SamplingModelRegistry<TModel>;
  getCurrentModel: () => TModel | undefined;
  getSignal: () => AbortSignal | undefined;
  recordUsage?: ((record: SamplingUsageRecord) => void) | undefined;
}

export type ServerSamplingConfig<TModel extends SamplingModel = SamplingModel> = Omit<
  SamplingHandlerOptions<TModel>,
  "serverName"
>;

export function registerSamplingHandler<TModel extends SamplingModel = SamplingModel>(
  client: Client,
  options: SamplingHandlerOptions<TModel>,
  own: (run: () => Promise<CreateMessageResult>) => Promise<CreateMessageResult> = (run) => run(),
): void {
  // Own the handler's real promise, not the SDK caller's cancellable response facade.
  client.setRequestHandler("sampling/createMessage", (request, ctx) =>
    own(() => {
      const signal = combineAbortSignals(options.getSignal(), ctx.mcpReq.signal);
      return handleSamplingRequest({ ...options, getSignal: () => signal }, request);
    }),
  );
}

export async function handleSamplingRequest<TModel extends SamplingModel = SamplingModel>(
  options: SamplingHandlerOptions<TModel>,
  request: CreateMessageRequest,
): Promise<CreateMessageResult> {
  const params = request.params;
  const signal = options.getSignal();
  throwIfAborted(signal);

  validateSamplingFeatures(params);

  const messages = params.messages.map(convertSamplingMessage);
  const model = await resolveSamplingModel(options, params.modelPreferences);
  throwIfAborted(signal);
  await confirmSampling(
    options,
    "Approve MCP sampling request",
    formatRequestApproval(
      options.serverName,
      `${model.provider}/${model.id}`,
      params.systemPrompt,
      messages,
    ),
  );
  throwIfAborted(signal);

  const result = await abortable(
    options.modelRegistry.complete(
      model,
      {
        ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
        messages,
      },
      samplingCompletionOptions(model, params, signal),
    ),
    signal,
  );

  if (result.stopReason !== "error" && result.stopReason !== "aborted") {
    options.recordUsage?.({
      kind: "mcp_sampling",
      provider: result.provider,
      model: effectiveModel(result),
      usage: result.usage,
      note: options.serverName,
    });
  }

  throwIfAborted(signal);
  const converted = convertAssistantResult(result);
  await confirmSampling(
    options,
    "Return MCP sampling response",
    formatResponseApproval(options.serverName, converted),
  );
  return converted;
}

function validateSamplingFeatures(params: CreateMessageRequest["params"]): void {
  if ("task" in params && params.task) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "MCP sampling tasks are not supported",
    );
  }
  if (params.includeContext !== undefined && params.includeContext !== "none") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "MCP sampling context inclusion is not supported",
    );
  }
  if (params.tools && params.tools.length > 0) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "MCP sampling tool use is not supported",
    );
  }
  if (params.toolChoice) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "MCP sampling tool choice is not supported",
    );
  }
  if (params.stopSequences && params.stopSequences.length > 0) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "MCP sampling stop sequences are not supported",
    );
  }
  if (!Number.isSafeInteger(params.maxTokens) || params.maxTokens <= 0) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "MCP sampling maxTokens must be a positive integer",
    );
  }
  if (
    params.temperature !== undefined &&
    (!Number.isFinite(params.temperature) || params.temperature < 0)
  ) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "MCP sampling temperature must be a finite non-negative number",
    );
  }
}

/** OpenAI models that reject `temperature` on Responses APIs when `compat.supportsTemperature` is unset. */
const TEMPERATURE_REJECTING_MODEL_IDS = new Set([
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.3-astra",
]);

function isTemperatureCompatEnabled(value: boolean | string): boolean {
  // Pi >=1.9 widens supportsTemperature to boolean | "effort-none"; treat any non-false value as
  // host-gated so the model's wire adapter enforces effort-specific rules without duplicating them.
  return value !== false;
}

function modelSupportsTemperature(model: SamplingModel): boolean {
  if (model.compat && "supportsTemperature" in model.compat) {
    const value: unknown = model.compat.supportsTemperature;
    if (typeof value === "boolean" || typeof value === "string") {
      return isTemperatureCompatEnabled(value);
    }
  }
  return !(
    TEMPERATURE_REJECTING_MODEL_IDS.has(model.id) &&
    (model.api === "openai-responses" ||
      model.api === "azure-openai-responses" ||
      model.api === "openai-codex-responses")
  );
}

function samplingCompletionOptions(
  model: SamplingModel,
  params: CreateMessageRequest["params"],
  signal: AbortSignal | undefined,
): SamplingCompletionOptions {
  const supportsTemperature = modelSupportsTemperature(model);
  return {
    maxTokens: params.maxTokens,
    ...(supportsTemperature && params.temperature !== undefined
      ? { temperature: params.temperature }
      : {}),
    ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
    ...(signal ? { signal } : {}),
  };
}

function formatRequestApproval(
  serverName: string,
  modelName: string,
  systemPrompt: string | undefined,
  messages: ReturnType<typeof convertSamplingMessage>[],
): string {
  const lines = [
    `${sanitizeTerminalText(serverName)} wants to sample ${messages.length} message${messages.length === 1 ? "" : "s"} with ${sanitizeTerminalText(modelName)}.`,
  ];
  if (systemPrompt !== undefined && systemPrompt !== "") {
    lines.push(`System: ${truncateAtWord(sanitizeTerminalDisplayText(systemPrompt), 400)}`);
  }
  for (const [index, message] of messages.entries()) {
    const text = message.content.map((block) => block.text).join("\n");
    lines.push(
      `${index + 1}. ${message.role}: ${truncateAtWord(sanitizeTerminalDisplayText(text), 400)}`,
    );
  }
  return lines.join("\n\n");
}

function formatResponseApproval(serverName: string, response: CreateMessageResult): string {
  const text =
    response.content.type === "text" ? response.content.text : `[${response.content.type} content]`;
  return `${sanitizeTerminalText(serverName)} will receive this response from ${sanitizeTerminalText(response.model)}:\n\n${truncateAtWord(sanitizeTerminalDisplayText(text), 1000)}`;
}

interface PreferenceBounds {
  readonly minCost: number;
  readonly span: number;
  readonly maxContext: number;
}

function normalizePriority(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function hasActivePriorities(preferences: ModelPreferences | undefined): boolean {
  return (
    normalizePriority(preferences?.costPriority) > 0 ||
    normalizePriority(preferences?.speedPriority) > 0 ||
    normalizePriority(preferences?.intelligencePriority) > 0
  );
}

function modelTotalCost(model: SamplingModel): number {
  const input = Number.isFinite(model.cost.input) ? Math.max(0, model.cost.input) : 0;
  const output = Number.isFinite(model.cost.output) ? Math.max(0, model.cost.output) : 0;
  return input + output;
}

function computePreferenceBounds(models: readonly SamplingModel[]): PreferenceBounds {
  let minCost = Number.POSITIVE_INFINITY;
  let maxCost = 0;
  let maxContext = 1;
  for (const model of models) {
    const cost = modelTotalCost(model);
    if (cost < minCost) {
      minCost = cost;
    }
    if (cost > maxCost) {
      maxCost = cost;
    }
    if (Number.isFinite(model.contextWindow) && model.contextWindow > maxContext) {
      maxContext = model.contextWindow;
    }
  }
  if (!Number.isFinite(minCost)) {
    minCost = 0;
  }
  return { minCost, span: Math.max(0, maxCost - minCost), maxContext };
}

function scoreSamplingModel(input: {
  model: SamplingModel;
  preferences: ModelPreferences;
  bounds: PreferenceBounds;
}): number {
  const { model, preferences, bounds } = input;
  const costPriority = normalizePriority(preferences.costPriority);
  const speedPriority = normalizePriority(preferences.speedPriority);
  const intelligencePriority = normalizePriority(preferences.intelligencePriority);
  const costNorm = bounds.span > 0 ? 1 - (modelTotalCost(model) - bounds.minCost) / bounds.span : 1;
  const speedNorm = (model.reasoning ? 0 : 0.5) + 0.5 * costNorm;
  const ctxNorm = Number.isFinite(model.contextWindow)
    ? Math.max(0, model.contextWindow) / bounds.maxContext
    : 0;
  const intelligenceNorm = (model.reasoning ? 0.5 : 0) + 0.25 * ctxNorm + 0.25 * (1 - costNorm);
  return (
    costPriority * costNorm + speedPriority * speedNorm + intelligencePriority * intelligenceNorm
  );
}

function sortByModelPreferences<TModel extends SamplingModel>(
  models: readonly TModel[],
  preferences: ModelPreferences | undefined,
  bounds: PreferenceBounds,
): TModel[] {
  const ordered = [...models];
  if (!preferences || !hasActivePriorities(preferences)) {
    return ordered;
  }
  return ordered.sort(
    (left, right) =>
      scoreSamplingModel({ model: right, preferences, bounds }) -
      scoreSamplingModel({ model: left, preferences, bounds }),
  );
}

function matchesSamplingHint(model: SamplingModel, normalizedHint: string): boolean {
  const searchableNames = [`${model.provider}/${model.id}`, model.id, model.name];
  return searchableNames.some((name) => name.toLowerCase().includes(normalizedHint));
}

function samplingCandidates<TModel extends SamplingModel>(
  options: SamplingHandlerOptions<TModel>,
  modelPreferences: ModelPreferences | undefined,
): TModel[] {
  const candidates: TModel[] = [];
  const availableModels = options.modelRegistry.getAvailable();
  const currentModel = options.getCurrentModel();
  const basePool: TModel[] = [];
  if (currentModel) {
    addSamplingCandidate(basePool, currentModel);
  }
  for (const model of availableModels) {
    addSamplingCandidate(basePool, model);
  }
  const bounds = computePreferenceBounds(basePool);

  for (const hint of modelPreferences?.hints ?? []) {
    const normalizedHint = (hint.name ?? "").trim().toLowerCase();
    if (normalizedHint === "") {
      continue;
    }
    const hintMatches = basePool.filter((model) => matchesSamplingHint(model, normalizedHint));
    for (const model of sortByModelPreferences(hintMatches, modelPreferences, bounds)) {
      addSamplingCandidate(candidates, model);
    }
  }

  for (const model of sortByModelPreferences(basePool, modelPreferences, bounds)) {
    addSamplingCandidate(candidates, model);
  }

  return candidates;
}

async function resolveSamplingModel<TModel extends SamplingModel>(
  options: SamplingHandlerOptions<TModel>,
  modelPreferences: ModelPreferences | undefined,
): Promise<TModel> {
  const candidates = samplingCandidates(options, modelPreferences);
  const errors: string[] = [];
  const signal = options.getSignal();
  for (const model of candidates) {
    throwIfAborted(signal);
    const auth = await abortable(options.modelRegistry.getApiKeyAndHeaders(model), signal);
    throwIfAborted(signal);
    if (!auth.ok) {
      errors.push(`${model.provider}/${model.id}: ${auth.error}`);
      continue;
    }
    return model;
  }

  if (errors.length > 0) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `No configured auth for MCP sampling model. ${errors.join("; ")}`,
    );
  }
  throw new ProtocolError(
    ProtocolErrorCode.InternalError,
    "No Pi model is available for MCP sampling",
  );
}

function addSamplingCandidate<TModel extends SamplingModel>(
  candidates: TModel[],
  model: TModel,
): void {
  if (
    !candidates.some(
      (candidate) => candidate.provider === model.provider && candidate.id === model.id,
    )
  ) {
    candidates.push(model);
  }
}

async function confirmSampling<TModel extends SamplingModel>(
  options: SamplingHandlerOptions<TModel>,
  title: string,
  message: string,
): Promise<void> {
  if (options.autoApprove) {
    return;
  }
  if (!options.ui) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      "MCP sampling requires interactive approval. Set settings.samplingAutoApprove to true to allow it without UI.",
    );
  }
  const signal = options.getSignal();
  const approved = await abortable(
    options.ui.confirm(title, message, signal ? { signal } : undefined),
    signal,
  );
  throwIfAborted(signal);
  if (!approved) {
    throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "MCP sampling request was declined");
  }
}

function convertSamplingMessage(message: SamplingMessage): SamplingContextMessage {
  const blocks = Array.isArray(message.content) ? message.content : [message.content];
  if (message.role === "user") {
    return {
      role: "user",
      content: blocks.map(convertUserContent),
      timestamp: Date.now(),
    };
  }

  return {
    role: "assistant",
    content: blocks.map(convertAssistantContent),
    api: "mcp-sampling",
    provider: "mcp",
    model: "sampling-request",
    usage: zeroUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function convertUserContent(block: SamplingMessageContentBlock): SamplingTextContent {
  if (block.type === "text") {
    return { type: "text", text: block.text };
  }
  throw new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    `MCP sampling ${block.type} content is not supported`,
  );
}

function convertAssistantContent(block: SamplingMessageContentBlock): SamplingTextContent {
  if (block.type === "text") {
    return { type: "text", text: block.text };
  }
  throw new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    `MCP sampling assistant ${block.type} content is not supported`,
  );
}

function convertAssistantResult(message: SamplingCompletionResult): CreateMessageResult {
  if (message.stopReason === "error") {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      message.errorMessage ?? "MCP sampling model call failed",
    );
  }
  if (message.stopReason === "aborted") {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      message.errorMessage ?? "MCP sampling model call was aborted",
    );
  }

  const text = message.content
    .flatMap((block) => {
      if (block.type === "text" && "text" in block && typeof block.text === "string") {
        return [block.text];
      }
      if (block.type === "thinking") {
        return [];
      }
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        `MCP sampling result ${block.type} content is not supported`,
      );
    })
    .join("\n\n")
    .trim();

  if (text === "") {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "MCP sampling result did not contain text content",
    );
  }

  return {
    role: "assistant",
    content: { type: "text", text },
    model: `${message.provider}/${effectiveModel(message)}`,
    stopReason: mapStopReason(message.stopReason),
  };
}

function effectiveModel(result: SamplingCompletionResult): string {
  return result.responseModel !== undefined && result.responseModel !== ""
    ? result.responseModel
    : result.model;
}

function mapStopReason(
  reason: SamplingCompletionResult["stopReason"],
): CreateMessageResult["stopReason"] {
  if (reason === "stop") {
    return "endTurn";
  }
  if (reason === "length") {
    return "maxTokens";
  }
  if (reason === "toolUse") {
    return "toolUse";
  }
  return reason;
}

function zeroUsage(): SamplingUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}
