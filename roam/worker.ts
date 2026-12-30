import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import {
  BACKGROUND_CONTEXT,
  type Context,
  contribute,
  defineFacet,
  type NativeWatchable,
  reportError,
  ThingKindsView,
  until,
  untilAborted,
  withAbortSignal,
  withCancel,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import {
  type ExecutionEnv,
  type Extension,
  NodeExecutionEnv,
  withChordHost,
  WorkerBusy,
  WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
  type MachineFetcher,
  MachineFetches,
  type MachineProcessStarter,
  MachineProcesses,
} from "@earendil-works/pi-roam/v1/worker/environments";
import {
  againWhen,
  HarnessPlugins,
  HeldThings,
  type OpenHarness,
  SessionHarness,
  SessionSettings,
  thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import type { ServerEntry } from "../config-types.ts";
import type {
  DurableMcpAdapter,
  DurableMcpAdapterOptions,
  DurableMcpSettingsOverlay,
  DurableOAuthCallbackHandler,
} from "../durable-types.ts";
import {
  Coexistence,
  followOwnership,
  inactive,
  type NativeFileText,
  type Ownership,
} from "./coexistence.ts";
import { messages } from "./messages.ts";
import { McpAdapterOAuthService } from "./oauth-contract.ts";
import { mcpAdapterPlugin } from "./plugin.ts";
import {
  McpAdapterServerSecrets,
  type McpAdapterSettingsId,
  McpAdapterSettingsKind,
  mergeSettingsLayers,
  SETTINGS_READ,
  type SettingsLayerRead,
  settingsToOverlay,
} from "./settings-contract.ts";
import { StatusWorker } from "./status-worker.ts";
import { sanitizeTerminalText } from "./terminal-text.ts";
import {
  createMachineFetch,
  createMachineStdioTransport,
  type Framing,
  machineEnvironment,
  readMachineTextFile,
} from "./transport-bridge.ts";

interface AdapterModule {
  readonly createDurableMcpAdapter: (options: DurableMcpAdapterOptions) => DurableMcpAdapter;
  readonly hasAdapterSpecificServerConfig: (definition: ServerEntry) => boolean;
}

function isAdapter(value: unknown): value is AdapterModule {
  return (
    typeof value === "object" &&
    value !== null &&
    "createDurableMcpAdapter" in value &&
    typeof value.createDurableMcpAdapter === "function" &&
    "hasAdapterSpecificServerConfig" in value &&
    typeof value.hasAdapterSpecificServerConfig === "function"
  );
}

function isFraming(value: unknown): value is Framing {
  return (
    typeof value === "object" &&
    value !== null &&
    "ReadBuffer" in value &&
    typeof value.ReadBuffer === "function" &&
    "serializeMessage" in value &&
    typeof value.serializeMessage === "function"
  );
}

function reconcileFailureMessage(error: unknown): string {
  const message = sanitizeTerminalText(error instanceof Error ? error.message : String(error));
  return message === "" ? messages("refreshFailed") : message;
}

// Node cannot strip TypeScript under node_modules. Chord's Git checkouts live
// outside it and skip the prepare script that builds dist.
function loadAdapter(): { adapter: AdapterModule; framing: Framing } {
  const manifest = pluginFile("plugin.json");
  const load = createRequire(manifest);
  const compiled = join(dirname(manifest), "..", "dist", "durable.js");
  const entry = load.resolve(existsSync(compiled) ? compiled : "../durable.ts");
  const adapter: unknown = load(entry);
  const framing: unknown = createRequire(entry)("@modelcontextprotocol/client");
  if (!isAdapter(adapter) || !isFraming(framing)) {
    throw new Error("The installed MCP adapter or its SDK is incomplete");
  }
  return { adapter, framing };
}

const OAUTH_CANCEL_TIMEOUT_MS = 5_000;

function oauthHandler(runtime: WorkerRuntime, lifetime: Context): DurableOAuthCallbackHandler {
  return {
    register: async ({ serverName, expectedState, signal }) => {
      const context = signal ? withAbortSignal(signal, lifetime) : lifetime;
      const service = runtime.host.hold(
        McpAdapterOAuthService,
        { session: runtime.session },
        lifetime,
      );
      let retained = false;
      try {
        const state = await until(service.state, (value) => value.kind !== "loading", context);
        if (state.kind !== "live") {
          return;
        }
        const result = await service.beginReturn({ serverName, expectedState }, context);
        if (!result.available) {
          return;
        }
        const registration = { registrationId: result.registrationId };
        retained = true;
        const release = (): void => {
          if (retained) {
            retained = false;
            service.release();
          }
        };
        return {
          redirectUrl: result.redirectUrl,
          waitForCallback: async (abort) => {
            try {
              const response = await service.waitForReturn(
                registration,
                abort ? withAbortSignal(abort, lifetime) : lifetime,
              );
              return { ...response };
            } finally {
              // A settled or failed wait consumed or invalidated the registration.
              release();
            }
          },
          dispose: () => {
            if (!retained) {
              return;
            }
            if (service.state.value.kind !== "live") {
              release();
              return;
            }
            retained = false;
            service
              .cancelReturn(
                registration,
                withAbortSignal(AbortSignal.timeout(OAUTH_CANCEL_TIMEOUT_MS), BACKGROUND_CONTEXT),
              )
              .then(() => service.release())
              .catch((error: unknown) => {
                if (service.state.value.kind === "live") {
                  reportError("MCP OAuth cancellation", error);
                }
                service.release();
              });
          },
        };
      } finally {
        if (!retained) {
          service.release();
        }
      }
    },
  };
}

interface Bridges {
  harness?: NativeWatchable<OpenHarness | undefined>;
  settings?: NativeWatchable<SessionSettings | null | undefined>;
  machines?: {
    starter: NativeWatchable<MachineProcessStarter>;
    fetcher: NativeWatchable<MachineFetcher>;
  };
  adapterSettings?: readonly McpAdapterSettingsId[] | undefined;
  ownership: Ownership;
  sawHarness: boolean;
  changed?: () => void;
}

async function readAdapterSettingsLayers(
  runtime: WorkerRuntime,
  things: readonly McpAdapterSettingsId[],
  pass: Context,
): Promise<SettingsLayerRead[]> {
  const service = runtime.host.hold(McpAdapterServerSecrets, { session: runtime.session }, pass);
  try {
    const state = await until(service.state, (value) => value.kind !== "loading", pass);
    if (state.kind !== "live") {
      throw new Error("MCP server secrets service is unavailable.");
    }
    const layers: SettingsLayerRead[] = [];
    for (const thing of things) {
      const { snapshot, secrets, unavailable } = await service.read({ thing }, pass);
      layers.push({ snapshot, secrets, unavailable });
    }
    return layers;
  } finally {
    service.release();
  }
}

async function resolveOverlayForPass(
  runtime: WorkerRuntime,
  activeSettings: readonly McpAdapterSettingsId[] | undefined,
  pass: Context,
): Promise<{
  readonly overlay: DurableMcpSettingsOverlay | undefined;
  readonly settingsServerNames: ReadonlySet<string> | undefined;
  readonly blockedUnavailable: ReadonlySet<string>;
  readonly unavailableErrors: ReadonlyMap<string, string>;
}> {
  if (activeSettings === undefined || activeSettings.length === 0) {
    return {
      overlay: undefined,
      settingsServerNames: undefined,
      blockedUnavailable: new Set(),
      unavailableErrors: new Map(),
    };
  }
  const layers = await readAdapterSettingsLayers(runtime, activeSettings, pass);
  const merged = mergeSettingsLayers(layers);
  if (merged === undefined) {
    return {
      overlay: undefined,
      settingsServerNames: undefined,
      blockedUnavailable: new Set(),
      unavailableErrors: new Map(),
    };
  }
  const unavailableErrors = new Map<string, string>();
  for (const name of merged.unavailable) {
    unavailableErrors.set(
      name,
      "Stored credentials in Pi Secrets are unavailable on this Pi. Re-enter credentials in Settings.",
    );
  }
  return {
    overlay: settingsToOverlay(merged.snapshot, merged.secrets, merged.unavailable),
    settingsServerNames: new Set(Object.keys(merged.snapshot.servers)),
    blockedUnavailable: merged.unavailable,
    unavailableErrors,
  };
}

function mainLocation(bridges: Bridges, open: OpenHarness | undefined): Location | undefined {
  const settings = bridges.settings?.value;
  if (settings?.known === true) {
    return open?.locations.value[settings.main];
  }
  return open && Object.values(open.locations.value)[0];
}

function placementKey(bridges: Bridges): string | undefined {
  const location = mainLocation(bridges, bridges.harness?.value);
  return location ? `${location.machine}\0${location.folder}` : undefined;
}

async function currentTarget(
  runtime: WorkerRuntime,
  bridges: Bridges,
  context: Context,
): Promise<{ cwd: string; env?: ExecutionEnv }> {
  const open = bridges.harness?.value;
  const location = mainLocation(bridges, open);
  const env = location && (await open?.env(location, context));
  // A remote path must never be interpreted as a local project while its environment is unavailable.
  return env ? { cwd: env.cwd, env } : { cwd: runtime.dir };
}

interface NativeTextRead {
  readonly text: string | undefined;
  readonly unreadable: boolean;
}

async function readNativeText(
  env: ExecutionEnv,
  path: string,
  context: Context,
): Promise<NativeTextRead> {
  try {
    return { text: await readMachineTextFile(env, path, context), unreadable: false };
  } catch (error) {
    if (context.abortSignal?.aborted === true) {
      throw error;
    }
    return { text: undefined, unreadable: true };
  }
}

function makeNativeFileText(
  base: {
    readonly source: "machine" | "project";
    readonly machine: string;
    readonly folder?: string;
  },
  read: NativeTextRead,
): NativeFileText {
  return { ...base, text: read.text, ...(read.unreadable ? { unreadable: true } : {}) };
}

async function collectLocationFiles(
  env: ExecutionEnv,
  location: Location,
  ownership: Ownership,
  machines: Map<string, Promise<NativeTextRead>>,
  context: Context,
): Promise<NativeFileText[]> {
  const entries: NativeFileText[] = [];
  if (ownership.machineFile) {
    let pending = machines.get(env.id);
    if (pending === undefined) {
      pending = readNativeText(env, "~/.config/pi/mcp.json", context);
      machines.set(env.id, pending);
    }
    const read = await pending;
    context.abortSignal?.throwIfAborted();
    entries.push(makeNativeFileText({ source: "machine", machine: env.id }, read));
  }
  if (ownership.projectFile) {
    const joined = await env.joinPath([location.folder, ".pi", "mcp.json"], context);
    context.abortSignal?.throwIfAborted();
    if (joined.ok) {
      const read = await readNativeText(env, joined.value, context);
      context.abortSignal?.throwIfAborted();
      entries.push(
        makeNativeFileText({ source: "project", machine: env.id, folder: location.folder }, read),
      );
    }
  }
  return entries;
}

export async function nativeLocationFiles(
  open: Pick<OpenHarness, "env" | "locations"> | undefined,
  ownership: Ownership,
  context: Context,
): Promise<NativeFileText[]> {
  if (!open || !ownership.active || (!ownership.machineFile && !ownership.projectFile)) {
    return [];
  }
  const files: NativeFileText[] = [];
  const seen = new Set<string>();
  const machines = new Map<string, Promise<NativeTextRead>>();
  for (const location of Object.values(open.locations.value)) {
    const key = `${location.machine}\0${location.folder}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const env = await open.env(location, context);
    context.abortSignal?.throwIfAborted();
    if (!env) {
      continue;
    }
    files.push(...(await collectLocationFiles(env, location, ownership, machines, context)));
  }
  return files;
}

function machineHooks(
  bridges: Bridges,
  framing: Framing,
  lifetime: Context,
): NonNullable<DurableMcpAdapterOptions["resolveTransportHooks"]> {
  return (target) => {
    if (!bridges.sawHarness && target.env === undefined) {
      return;
    }
    const open = bridges.harness?.value;
    if (!open) {
      throw new Error("The conversation's MCP machine is unavailable");
    }
    const environment = (context: Context, cwd?: string): Promise<ExecutionEnv> =>
      machineEnvironment(open, target, context, cwd);
    if (!bridges.machines) {
      throw new Error("Pi Roam's machine transports are unavailable");
    }
    const currentFetcher = (): MachineFetcher => {
      try {
        const current = bridges.machines?.fetcher.value;
        if (current) {
          return current;
        }
      } catch {
        // Detached registry watchables throw when their provider unloads.
      }
      throw new Error("Pi Roam's machine transports are unavailable");
    };
    const currentStarter = (): MachineProcessStarter => {
      try {
        const current = bridges.machines?.starter.value;
        if (current) {
          return current;
        }
      } catch {
        // Detached registry watchables throw when their provider unloads.
      }
      throw new Error("Pi Roam's machine transports are unavailable");
    };
    return {
      fetch: createMachineFetch(currentFetcher, environment, lifetime),
      createStdioTransport: createMachineStdioTransport(
        currentStarter,
        environment,
        framing,
        lifetime,
      ),
    };
  };
}

async function attach<K extends "harness" | "settings" | "machines">(
  bridges: Bridges,
  key: K,
  value: Required<Bridges>[K],
  context: Context,
  watch: () => ReturnType<typeof againWhen>,
): Promise<void> {
  bridges[key] = value;
  let stop: (() => void) | undefined;
  function refresh(): void {
    stop?.();
    stop = watch()(refresh);
    bridges.changed?.();
  }
  try {
    refresh();
    await untilAborted(context);
  } finally {
    stop?.();
    delete bridges[key];
    bridges.changed?.();
  }
}

export default defineFacet((host) => {
  const status = new StatusWorker(host);
  // Each optional dependency has its own Chord lifetime, independent of plugin load order.
  const bridges: Bridges = { ownership: inactive, sawHarness: false };
  contribute(host, mcpAdapterPlugin.id("harness"), (part) => {
    const harness = part.registry(SessionHarness);
    part.onLive(async (ctx) => {
      bridges.sawHarness = true;
      await attach(bridges, "harness", harness, ctx, () => {
        const sources: NativeWatchable<unknown>[] = [harness];
        if (harness.value) {
          sources.push(harness.value.locations);
        }
        return againWhen(sources, (value) => value);
      });
    });
  });
  contribute(host, mcpAdapterPlugin.id("settings"), (part) => {
    const settings = part.registry(SessionSettings);
    part.onLive((ctx) =>
      attach(bridges, "settings", settings, ctx, () =>
        againWhen([settings], (value) => (value?.known === true ? value.main : undefined)),
      ),
    );
  });
  contribute(host, mcpAdapterPlugin.id("ownership"), (part) => {
    const held = part.registry(HeldThings);
    const kinds = part.get(ThingKindsView, {});
    part.onLive(async (ctx) => {
      const stop = followOwnership(kinds.kinds, held, (value) => {
        bridges.ownership = value;
        bridges.changed?.();
      });
      try {
        await untilAborted(ctx);
      } finally {
        stop();
        bridges.ownership = inactive;
        bridges.changed?.();
      }
    });
  });
  contribute(host, mcpAdapterPlugin.id("machines"), (part) => {
    const starter = part.registry(MachineProcesses);
    const fetcher = part.registry(MachineFetches);
    part.onLive((ctx) =>
      attach(bridges, "machines", { starter, fetcher }, ctx, () =>
        againWhen<unknown, unknown>([starter, fetcher], (value) => value),
      ),
    );
  });
  contribute(host, mcpAdapterPlugin.id("adapter-settings"), (part) => {
    thingHarness(part, McpAdapterSettingsKind, (held) => {
      // `held` is ordered outermost (Global) -> nearest (workspace). Watch every readable
      // layer so ancestor servers stay inherited when a nearer workspace overrides options.
      const readable: McpAdapterSettingsId[] = [];
      const watchables: NativeWatchable<unknown>[] = [];
      for (const entry of held) {
        if (!entry.granted.has("read")) {
          continue;
        }
        const read = withTicks(entry.ref, "read");
        if (read !== undefined) {
          readable.push(entry.thing);
          for (const key of SETTINGS_READ) {
            watchables.push(read[key]);
          }
        }
      }
      if (readable.length === 0) {
        bridges.adapterSettings = undefined;
        bridges.changed?.();
        return {};
      }
      bridges.adapterSettings = readable;
      bridges.changed?.();
      return {
        again: againWhen<unknown, unknown>(watchables, (value) => value),
      };
    });
  });
  contribute(host, mcpAdapterPlugin.id("worker"), (self) => {
    const worker = self.registry(WorkerRuntime);
    const extensions = self.writable<readonly Extension[]>([]);
    const busy = self.writable(0);
    self.contribute(HarnessPlugins, extensions);
    self.contribute(WorkerBusy, busy);
    self.onLive(async (ctx) => {
      const runtime = worker.value;
      if (runtime.ending) {
        return;
      }
      // SSH resolves the target through Chord on every environment, process, and fetch.
      const { context, cancel } = withCancel(withChordHost(runtime.host, ctx));
      const { adapter, framing } = loadAdapter();
      const ownership = new Coexistence(adapter.hasAdapterSpecificServerConfig);
      const localEnvId = new NodeExecutionEnv({ cwd: runtime.dir }).id;
      const outputDirectory = join(runtime.dir, "mcp-outputs");
      let activePlacementKey: string | undefined;
      let revision = 0;
      let publishingRevision = 0;
      let passAbort: AbortController | undefined;
      const current = (pass: number): boolean =>
        pass === revision && context.abortSignal?.aborted !== true;
      const busyByController = new Map<symbol, number>();
      function updateBusy(id: symbol, count: number): void {
        if (count === 0) {
          busyByController.delete(id);
        } else if (id === activeControllerId) {
          busyByController.set(id, count);
        } else {
          return;
        }
        if (context.abortSignal?.aborted !== true) {
          busy.set([...busyByController.values()].reduce((sum, value) => sum + value, 0));
        }
      }
      let activeOverlay: DurableMcpSettingsOverlay | undefined;
      let blockedUnavailableServers: ReadonlySet<string> = new Set();
      let activeSettingsServerNames: ReadonlySet<string> | undefined;
      let activeUnavailableErrors: ReadonlyMap<string, string> = new Map();
      const options: DurableMcpAdapterOptions = {
        outputDirectory,
        includeNativePi: true,
        markDirectForRoam: true,
        resolveOverlay: () => activeOverlay,
        shouldManageServer: (serverName, definition, sourcePath, allDefinitions, scope) =>
          !blockedUnavailableServers.has(serverName) &&
          ownership.shouldManageServer(serverName, definition, sourcePath, allDefinitions, scope),
        resolveServerNamespace: ownership.resolveServerNamespace,
        resolveTransportHooks: machineHooks(bridges, framing, context),
        readEnvTextFile: async ({ env, path, signal }) => {
          const open = bridges.harness?.value;
          if (!open) {
            throw new Error("The conversation's MCP machine is unavailable");
          }
          const read = signal ? withAbortSignal(signal, context) : context;
          const machine = await machineEnvironment(open, { env, cwd: env.cwd }, read);
          const text = await readMachineTextFile(machine, path, read);
          read.abortSignal?.throwIfAborted();
          ownership.observeMachineFile(env.id, path, text);
          return text;
        },
        oauthCallbackHandler: oauthHandler(runtime, context),
      };
      let controller: DurableMcpAdapter | undefined;
      let activeControllerId: symbol | undefined;
      const retiring = new Set<Promise<void>>();
      let closing: Promise<void> | undefined;
      let work: Promise<Error | undefined> = Promise.resolve(undefined);
      function retireController(): void {
        const previous = controller;
        if (!previous) {
          return;
        }
        const previousId = activeControllerId;
        controller = undefined;
        activeControllerId = undefined;
        activePlacementKey = undefined;
        if (previousId !== undefined) {
          updateBusy(previousId, 0);
        }
        if (ctx.abortSignal?.aborted !== true) {
          extensions.set([]);
        }
        status.setAdapter(undefined);
        const completion = previous.close(BACKGROUND_CONTEXT);
        retiring.add(completion);
        completion
          .finally(() => retiring.delete(completion))
          .catch((error: unknown) => reportError("MCP adapter retirement", error));
      }
      function applyOwnership(
        target: { cwd: string; env?: ExecutionEnv },
        passOwnership: Ownership,
      ): void {
        ownership.ownership = passOwnership;
        ownership.setMachineId(target.env?.id);
        ownership.cwd = target.cwd;
        ownership.isLocalMachine = target.env === undefined || target.env.id === localEnvId;
      }
      function liveController(): boolean {
        return controller !== undefined && controller.phase !== "idle";
      }
      async function createController(
        target: { cwd: string; env?: ExecutionEnv },
        pass: Context,
      ): Promise<DurableMcpAdapter> {
        await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
        pass.abortSignal?.throwIfAborted();
        const id = Symbol();
        activeControllerId = id;
        activePlacementKey = placementKey(bridges);
        const created = adapter.createDurableMcpAdapter({
          ...options,
          ...target,
          onBusyChange: (count) => {
            updateBusy(id, count);
            if (count === 0 && id === activeControllerId && current(publishingRevision)) {
              status.publish();
            }
          },
          onExtensionChange: (extension) => {
            if (id === activeControllerId && current(publishingRevision)) {
              extensions.set([extension]);
              status.publish();
            }
          },
        });
        controller = created;
        status.env = target.env;
        status.setAdapter(created);
        try {
          await created.start(pass);
        } catch (error) {
          if (controller === created) {
            retireController();
          }
          throw error;
        }
        return created;
      }
      async function applyTarget(
        target: { cwd: string; env?: ExecutionEnv },
        pass: Context,
        myRevision: number,
      ): Promise<DurableMcpAdapter> {
        // A failed start retains its original environment, even if the machine reconnects in place.
        if (controller?.phase === "idle" && status.env !== target.env) {
          retireController();
        }
        if (!controller) {
          return createController(target, pass);
        }
        const active = controller;
        await active.reconcile({ ...target, context: pass });
        if (current(myRevision)) {
          status.env = target.env;
        }
        return active;
      }
      async function close(): Promise<void> {
        cancel();
        activeControllerId = undefined;
        busyByController.clear();
        if (ctx.abortSignal?.aborted !== true) {
          busy.set(0);
          extensions.set([]);
        }
        status.setAdapter(undefined);
        closing ??= controller?.close(BACKGROUND_CONTEXT) ?? Promise.resolve();
        try {
          await closing;
        } finally {
          await Promise.allSettled(retiring);
        }
      }
      const unregister = runtime.atEnd(async () => {
        await close();
        await work;
      });
      let pending = false;
      function recordReconcileFailure(error: unknown): Error {
        const failure = liveController()
          ? new Error(reconcileFailureMessage(error))
          : new Error(status.setFailed());
        if (liveController()) {
          status.setReady();
        }
        reportError("MCP adapter reconciliation", error);
        return failure;
      }
      async function applyResolvedPass(
        target: { cwd: string; env?: ExecutionEnv },
        passOwnership: Ownership,
        locationFiles: readonly NativeFileText[],
        resolvedOverlay: Awaited<ReturnType<typeof resolveOverlayForPass>>,
        pass: Context,
        myRevision: number,
      ): Promise<DurableMcpAdapter> {
        const previousController = controller;
        const priorState = {
          activeOverlay,
          blockedUnavailableServers,
          settingsServerNames: activeSettingsServerNames,
          unavailableErrors: activeUnavailableErrors,
          rollbackOwnership: ownership.captureRollback(),
          publishingRevision,
        };
        applyOwnership(target, passOwnership);
        ownership.setNativeFiles(locationFiles);
        blockedUnavailableServers = resolvedOverlay.blockedUnavailable;
        activeOverlay = resolvedOverlay.overlay;
        activeSettingsServerNames = resolvedOverlay.settingsServerNames;
        activeUnavailableErrors = resolvedOverlay.unavailableErrors;
        status.setSettingsServers(activeSettingsServerNames, activeUnavailableErrors);
        publishingRevision = myRevision;
        try {
          return await applyTarget(target, pass, myRevision);
        } catch (error) {
          if (
            previousController !== undefined &&
            controller === previousController &&
            liveController()
          ) {
            priorState.rollbackOwnership();
            activeOverlay = priorState.activeOverlay;
            blockedUnavailableServers = priorState.blockedUnavailableServers;
            activeSettingsServerNames = priorState.settingsServerNames;
            activeUnavailableErrors = priorState.unavailableErrors;
            status.setSettingsServers(activeSettingsServerNames, activeUnavailableErrors);
          } else {
            publishingRevision = priorState.publishingRevision;
          }
          throw error;
        }
      }
      async function reconcile(): Promise<Error | undefined> {
        pending = false;
        const myRevision = revision;
        passAbort = new AbortController();
        const pass = withAbortSignal(passAbort.signal, context);
        try {
          pass.abortSignal?.throwIfAborted();
          if (current(myRevision) && !liveController()) {
            status.setStarting();
          }
          const target = await currentTarget(runtime, bridges, pass);
          if (!current(myRevision)) {
            return undefined;
          }
          if (bridges.sawHarness && !target.env) {
            retireController();
            if (current(myRevision)) {
              status.setUnavailable();
            }
            return undefined;
          }
          const passOwnership = bridges.ownership;
          const locationFiles = await nativeLocationFiles(
            bridges.harness?.value,
            passOwnership,
            pass,
          );
          if (!current(myRevision)) {
            return undefined;
          }
          const resolvedOverlay = await resolveOverlayForPass(
            runtime,
            bridges.adapterSettings,
            pass,
          );
          if (!current(myRevision)) {
            return undefined;
          }
          const active = await applyResolvedPass(
            target,
            passOwnership,
            locationFiles,
            resolvedOverlay,
            pass,
            myRevision,
          );
          // A lazy startup may have no catalog changes to trigger onExtensionChange.
          if (current(myRevision)) {
            activePlacementKey = placementKey(bridges);
            status.setReady();
            if (extensions.value[0] !== active.extension) {
              extensions.set([active.extension]);
            }
          }
          return undefined;
        } catch (error) {
          if (current(myRevision)) {
            return recordReconcileFailure(error);
          }
          return undefined;
        } finally {
          passAbort = undefined;
        }
      }
      function changed(): void {
        revision++;
        passAbort?.abort();
        if (context.abortSignal?.aborted === true) {
          return;
        }
        const nextKey = placementKey(bridges);
        if (bridges.sawHarness && controller !== undefined && nextKey !== activePlacementKey) {
          retireController();
        }
        if (pending) {
          return;
        }
        pending = true;
        work = work.then(() => reconcile());
      }
      try {
        if (context.abortSignal?.aborted === true) {
          return;
        }
        bridges.changed = changed;
        status.setReload(async () => {
          context.abortSignal?.throwIfAborted();
          changed();
          // A superseding placement or configuration change replaces `work` with
          // another pass while the first is running; wait for the latest accepted one.
          let awaited: Promise<Error | undefined>;
          let failure: Error | undefined;
          do {
            awaited = work;
            failure = await awaited;
          } while (awaited !== work);
          context.abortSignal?.throwIfAborted();
          if (failure !== undefined) {
            throw failure;
          }
        });
        changed();
        await untilAborted(context);
      } finally {
        delete bridges.changed;
        status.setReload(undefined);
        try {
          await close();
          await work;
        } finally {
          unregister();
        }
      }
    });
  });
});
