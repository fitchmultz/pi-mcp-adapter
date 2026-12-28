import { hash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  ToolDefinition,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { isFrozenMetadata } from "./metadata-freeze.ts";
import type { MetadataCache } from "./metadata-cache.ts";
import type { McpExtensionState } from "./state.ts";
import { applyResolvedToolName, getBaseToolName } from "./tool-metadata.ts";
import {
  isServerDisabled,
  type DirectToolSpec,
  type McpConfig,
  type ToolMetadata,
} from "./types.ts";
import {
  catalogDefinition,
  catalogNamespace,
  collectCatalog,
  hiddenCatalogDefinition,
  resolveCatalogNames,
  type CatalogTool,
  type LoaderDependencies,
  type Selection,
  type UnpinnedToolExposure,
} from "./tool-loader-catalog.ts";
import { logger } from "./logger.ts";

const key = (value: Selection): string => JSON.stringify([value.server, value.tool]);
/**
 * How a registered tool is exposed to Pi: pinned and active from startup, deferred so tool_search
 * loads it, or withdrawn after it left the catalog. Pi cannot unregister a tool, so a withdrawn
 * one is re-registered hidden.
 */
type Exposure =
  | { kind: "pinned" | UnpinnedToolExposure }
  | { kind: "pending"; gained: boolean }
  | {
      kind: "withdrawn";
      pinned: boolean;
      /** Whether the pin was active, explicitly requested, or selected on the new branch. */
      resumes: boolean;
    };

type FrozenFingerprint = {
  readonly source: ToolMetadata;
  readonly spec: DirectToolSpec;
  readonly name: string;
  readonly description?: string | undefined;
  readonly instructionsHash: string;
  readonly exposure: CatalogTool["exposure"];
};

function digest({
  spec,
  name,
  description,
  instructionsHash,
  exposure,
}: FrozenFingerprint): string {
  return hash(
    "sha256",
    JSON.stringify({ spec, name, description, instructionsHash, exposure }),
    "hex",
  );
}

function matchesFingerprint(
  previous: FrozenFingerprint | string,
  next: FrozenFingerprint,
): boolean {
  if (typeof previous === "string") {
    return previous === digest(next);
  }
  if (
    previous.name !== next.name ||
    previous.description !== next.description ||
    previous.instructionsHash !== next.instructionsHash ||
    previous.exposure !== next.exposure
  ) {
    return false;
  }
  return previous.source === next.source || digest(previous) === digest(next);
}

type Registration = {
  server: string;
  originalName: string;
  name: string;
  fingerprint: FrozenFingerprint | string;
  exposure: Exposure;
};

interface ServerRegistrationContext {
  readonly instructions: string | undefined;
  readonly instructionsHash: string;
  readonly namespace: NonNullable<ToolDefinition["namespace"]>;
}

interface RegisterPassContext {
  readonly cache: MetadataCache | null;
  readonly claimedNames: ReadonlySet<string>;
  readonly active: ReadonlySet<string>;
  readonly servers: Map<string, ServerRegistrationContext>;
}

interface ToolLoader {
  sync: (
    config: McpConfig,
    cache: MetadataCache | null,
    env?: string[] | null,
    registerGateways?: (pins: DirectToolSpec[]) => boolean | undefined,
  ) => DirectToolSpec[];
  /** Refresh deferred tools and settle pins that had no verified schema when the catalog froze. */
  syncDeferred: (
    config: McpConfig,
    cache: MetadataCache | null,
    env?: string[] | null,
    registerGateways?: (pins: DirectToolSpec[]) => boolean | undefined,
  ) => void;
  activateDiscoverers: (manager: ExtensionContext["sessionManager"] | undefined) => void;
  warnIfCodemodeUnavailable: () => void;
  /** Decides every registered pin again after a session start or tree navigation. */
  settlePins: () => void;
  /** Server name owning a registered MCP tool name, if known. */
  serverForTool: (name: string) => string | undefined;
  /** Cached set of `mcp_<server>` namespaces with deferred or codemode registrations. */
  codemodeNamespaces: () => ReadonlySet<string>;
  /** Whether Pi's `codemode` tool exposes `reachesTools` in this runtime. */
  isCodemodeReachable: () => boolean;
  /** Write resolved disambiguated tool names into `state.toolMetadata`. */
  syncMetadataNames: () => void;
  /** True when the last `sync()` already registered the exact catalog currently in `state`. */
  isSyncedWithState: (state: McpExtensionState) => boolean;
}

type DeferredBranchManager = {
  getBranch: (fromId?: string, options?: { images: "defer" }) => SessionEntry[];
};

type DeferredEntryManager = {
  getEntry: (id: string, options?: { images: "defer" }) => SessionEntry | undefined;
};

export function getDeferredBranch(manager: DeferredBranchManager): SessionEntry[] {
  return manager.getBranch(undefined, { images: "defer" });
}

export function getDeferredEntry(
  manager: DeferredEntryManager,
  id: string,
): SessionEntry | undefined {
  return manager.getEntry(id, { images: "defer" });
}

/** Replays the branch's recorded tool loadout (Pi docs/session-format.md) for one tool. */
export function removedOnBranch(
  manager: ExtensionContext["sessionManager"],
  name: string,
): boolean {
  let removed = false;
  for (const entry of getDeferredBranch(manager)) {
    if (entry.type !== "message" || entry.message.role !== "system") {
      continue;
    }
    if (entry.message.toolsRemoved?.some((tool) => tool.name === name) === true) {
      removed = true;
    }
    if (entry.message.toolsAdded?.some((tool) => tool.name === name) === true) {
      removed = false;
    }
  }
  return removed;
}

/** A newly selected pin overrides a recorded removal. First registration and verification don't. */
function gainsPin(existing: Registration | undefined): boolean {
  const exposure = existing?.exposure;
  switch (exposure?.kind) {
    case "pending":
      return exposure.gained;
    case "withdrawn":
      return !exposure.pinned || exposure.resumes;
    case "deferred":
    case "codemode":
      return true;
    case "pinned":
    case undefined:
      return false;
  }
}

function hadPin(existing: Registration | undefined): boolean {
  const exposure = existing?.exposure;
  return exposure?.kind === "withdrawn" ? exposure.pinned : exposure?.kind === "pinned";
}

function withdrawnExposure(
  exposure: Exclude<Exposure, { kind: "withdrawn" }>,
  active: boolean,
): Exposure {
  return {
    kind: "withdrawn",
    pinned: exposure.kind === "pinned" || exposure.kind === "pending",
    resumes: active || (exposure.kind === "pending" && exposure.gained),
  };
}

/** Fitch Pi also reports deselections that haven't reached the branch history yet. */
function isDeactivated(tool: ToolInfo): boolean {
  return Reflect.get(tool, "deactivated") === true;
}

/** A deliberate deselection settles the decision; a missing discovery tool can register later. */
function activateDiscoveryTool(
  pi: ExtensionAPI,
  manager: ExtensionContext["sessionManager"] | undefined,
  name: "tool_search" | "codemode",
): boolean {
  const tool = pi.getAllTools().find((candidate) => candidate.name === name);
  if (tool?.reachesTools === undefined) {
    return false;
  }
  const active = pi.getActiveTools();
  if (
    !active.includes(name) &&
    !isDeactivated(tool) &&
    (manager === undefined || !removedOnBranch(manager, name))
  ) {
    pi.setActiveTools([...active, name]);
  }
  return true;
}

/**
 * Registers the MCP catalog with Pi. Pinned tools are direct and active from startup; every
 * other catalog tool registers with deferred exposure so Pi's native tool_search loads it and the
 * transcript owns which loaded tools survive resume, reload and branch navigation. Tools that leave
 * the catalog are re-registered hidden, since Pi cannot unregister a tool.
 */
class Loader implements ToolLoader {
  private readonly pi: ExtensionAPI;
  private readonly dependencies: LoaderDependencies;
  private readonly registered = new Map<string, Registration>();
  private readonly namespaceSummaries = new Map<string, string>();
  private readonly ownedToolNames = new Set<string>();
  private readonly toolToServer = new Map<string, string>();
  /** Pins decided since the last session boundary, so a later live deselection is not undone. */
  private readonly settled = new Set<string>();
  private readonly settledDiscoverers = new Set<string>();
  private warnedCodemodeUnavailable = false;
  private codemodeReachable = false;
  private cachedCodemodeNamespaces: ReadonlySet<string> | undefined;
  private lastSyncSnapshot:
    | {
        readonly config: McpConfig;
        readonly serverTools: ReadonlyMap<string, readonly ToolMetadata[]>;
        readonly serverInstructions: ReadonlyMap<string, string | undefined>;
      }
    | undefined;
  private pendingPinServers = new Set<string>();
  constructor(pi: ExtensionAPI, dependencies: LoaderDependencies) {
    this.pi = pi;
    this.dependencies = dependencies;
  }

  private hideRegistration(registration: Registration): void {
    if (this.toolToServer.get(registration.name) !== registration.server) {
      return;
    }
    this.pi.registerTool(
      hiddenCatalogDefinition(
        registration.name,
        registration.server,
        registration.originalName,
        this.dependencies,
      ),
    );
    this.toolToServer.delete(registration.name);
  }

  private retireRenamed(
    existing: Registration,
    claimedNames: ReadonlySet<string>,
    active: ReadonlySet<string>,
  ): { lost?: string; wasActive: boolean } {
    const wasActive = active.has(existing.name);
    if (!claimedNames.has(existing.name)) {
      if (existing.exposure.kind !== "withdrawn") {
        this.hideRegistration(existing);
      }
      return { lost: existing.name, wasActive };
    }
    return { wasActive };
  }

  private instructionsFor(serverName: string, cache: MetadataCache | null): string | undefined {
    return (
      this.dependencies.getState()?.serverInstructions.get(serverName) ??
      cache?.servers[serverName]?.instructions
    );
  }

  private serverRegistrationContext(
    item: CatalogTool,
    pass: RegisterPassContext,
  ): ServerRegistrationContext {
    const serverName = item.spec.serverName;
    const existing = pass.servers.get(serverName);
    if (existing) {
      return existing;
    }
    const instructions = this.instructionsFor(serverName, pass.cache);
    const instructionsHash = instructions === undefined ? "" : hash("sha256", instructions, "hex");
    const namespace = catalogNamespace(
      serverName,
      item.description,
      instructions,
      this.namespaceSummaries.get(serverName),
    );
    this.namespaceSummaries.set(serverName, namespace.description ?? "");
    const created: ServerRegistrationContext = {
      instructions,
      instructionsHash,
      namespace,
    };
    pass.servers.set(serverName, created);
    return created;
  }

  /**
   * Reports a pin the tool lost, which Pi keeps active across re-registration, or one it gained or
   * regained active after withdrawal, which activates like a new pin within the session.
   */
  private register(
    item: CatalogTool,
    pass: RegisterPassContext,
  ): { lost?: string; gained?: string; deactivated?: string } {
    const { selection, name, exposure } = item;
    const serverCtx = this.serverRegistrationContext(item, pass);
    const fingerprint = { ...item, instructionsHash: serverCtx.instructionsHash };
    const id = key(selection);
    const existing = this.registered.get(id);
    if (
      existing &&
      existing.exposure.kind !== "withdrawn" &&
      matchesFingerprint(existing.fingerprint, fingerprint)
    ) {
      return item.demoted && pass.active.has(name) ? { deactivated: name } : {};
    }
    const retired =
      existing !== undefined && existing.name !== name
        ? this.retireRenamed(existing, pass.claimedNames, pass.active)
        : undefined;
    const definition = catalogDefinition(
      item,
      serverCtx.instructions,
      this.dependencies,
      serverCtx.namespace,
    );
    this.pi.registerTool(definition);
    this.ownedToolNames.add(name);
    this.registered.set(id, {
      server: selection.server,
      originalName: selection.tool,
      name,
      // A cache projection is immutable. Only digest it if a different projection replaces it.
      fingerprint: isFrozenMetadata(item.source) ? fingerprint : digest(fingerprint),
      exposure:
        exposure === "pending"
          ? { kind: exposure, gained: gainsPin(existing) }
          : { kind: exposure },
    });
    this.cachedCodemodeNamespaces = undefined;
    this.toolToServer.set(name, selection.server);
    const change = this.pinTransition(existing, exposure === "pinned", name, retired);
    let activeName: string | undefined;
    if (pass.active.has(name)) {
      activeName = name;
    } else if (existing !== undefined && pass.active.has(existing.name)) {
      activeName = existing.name;
    }
    return item.demoted && activeName !== undefined
      ? { ...change, deactivated: activeName }
      : change;
  }

  private pinTransition(
    existing: Registration | undefined,
    pinned: boolean,
    name: string,
    retired: { lost?: string; wasActive: boolean } | undefined,
  ): { lost?: string; gained?: string } {
    const gained = pinned && (retired?.wasActive === true || gainsPin(existing));
    const lost = retired === undefined && !pinned && hadPin(existing) ? name : retired?.lost;
    return {
      ...(lost !== undefined ? { lost } : {}),
      ...(gained ? { gained: name } : {}),
    };
  }

  private registeredTools(): Map<string, ToolInfo> {
    return new Map(this.pi.getAllTools().map((tool) => [tool.name, tool]));
  }

  private pinRemoved(name: string, registered: ReadonlyMap<string, ToolInfo>): boolean {
    const tool = registered.get(name);
    return (
      (tool !== undefined && isDeactivated(tool)) ||
      this.dependencies.removedOnBranch?.(name) === true
    );
  }

  /**
   * Pins register with `defaultActive: false`, so Pi activates one itself only when the session
   * names it (a `tools` allowlist or `+name`) or restores it from the branch's recorded loadout.
   * Respect both live and recorded deselections unless the user just gained a pin.
   */
  private activatePins(gained: ReadonlySet<string>, registered = this.registeredTools()): void {
    const pins = [...this.registered.values()]
      .filter(
        (item) =>
          item.exposure.kind === "pinned" &&
          registered.has(item.name) &&
          (gained.has(item.name) || !this.settled.has(item.name)),
      )
      .map((item) => item.name);
    const active = this.pi.getActiveTools();
    const activate = pins.filter(
      (name) => !active.includes(name) && (gained.has(name) || !this.pinRemoved(name, registered)),
    );
    for (const name of pins) {
      this.settled.add(name);
    }
    if (activate.length > 0) {
      this.pi.setActiveTools([...active, ...activate]);
    }
  }

  private deactivate(names: ReadonlySet<string>): void {
    if (names.size === 0) {
      return;
    }
    const active = this.pi.getActiveTools();
    if (active.some((name) => names.has(name))) {
      this.pi.setActiveTools(active.filter((name) => !names.has(name)));
    }
  }

  private withdraw(available: Set<string>, freezePins: boolean): void {
    const active = new Set(this.pi.getActiveTools());
    for (const [id, registration] of this.registered) {
      if (available.has(id) || registration.exposure.kind === "withdrawn") {
        continue;
      }
      if (
        freezePins &&
        (registration.exposure.kind === "pinned" || active.has(registration.name)) &&
        !this.hasWrongSavedOwner(registration.name, registration.server)
      ) {
        continue;
      }
      registration.exposure = withdrawnExposure(
        registration.exposure,
        active.has(registration.name),
      );
      registration.fingerprint = "";
      this.cachedCodemodeNamespaces = undefined;
      this.hideRegistration(registration);
    }
  }

  private baseCatalogItem(item: CatalogTool): CatalogTool {
    const baseName = getBaseToolName(item.source);
    if (baseName === item.name) {
      return item;
    }
    return { ...item, name: baseName, spec: { ...item.spec, prefixedName: baseName } };
  }

  private resolveNames(rawSpecs: readonly CatalogTool[], config: McpConfig): CatalogTool[] {
    this.dependencies.prepareSavedToolNames?.(config);
    const specs = rawSpecs.map((item) => this.baseCatalogItem(item));
    const foreign = new Set(
      this.pi
        .getAllTools()
        .map((tool) => tool.name)
        .filter((name) => !this.ownedToolNames.has(name)),
    );
    return resolveCatalogNames(specs, foreign, this.dependencies.savedToolNames);
  }

  /**
   * Write resolved public tool names back into `state.toolMetadata` so gateway search, describe,
   * and call match the exact names registered with Pi (and refresh MiniSearch via array replacement).
   */
  syncMetadataNames: ToolLoader["syncMetadataNames"] = () => {
    const state = this.dependencies.getState();
    if (!state) {
      return;
    }
    for (const [server, tools] of state.toolMetadata) {
      const updated = this.rewriteServerMetadata(server, tools);
      if (updated !== undefined) {
        state.toolMetadata.set(server, updated);
      }
    }
  };

  private rewriteServerMetadata(server: string, tools: ToolMetadata[]): ToolMetadata[] | undefined {
    let next: ToolMetadata[] | undefined;
    for (const [index, tool] of tools.entries()) {
      const reg =
        (tool.resourceUri ?? "").length > 0
          ? undefined
          : this.registered.get(key({ server, tool: tool.originalName }));
      if (!reg || reg.exposure.kind === "withdrawn" || reg.name === tool.name) {
        continue;
      }
      next ??= tools.slice();
      next[index] = applyResolvedToolName(tool, reg.name);
    }
    return next;
  }

  private isFrozenRegistration(item: CatalogTool, active: ReadonlySet<string>): boolean {
    const existing = this.registered.get(key(item.selection));
    return (
      active.has(item.name) ||
      existing?.exposure.kind === "pinned" ||
      (existing !== undefined && active.has(existing.name))
    );
  }

  private hasWrongSavedOwner(name: string, server: string): boolean {
    const saved = this.dependencies.savedToolNames;
    return saved?.has(name) === true && saved.get(name) !== server;
  }

  /** Freezing catalog updates must not preserve the previous branch's owner of a saved name. */
  private repairsSavedOwnership(item: CatalogTool): boolean {
    const existing = this.registered.get(key(item.selection));
    const currentOwner = this.toolToServer.get(item.name);
    return (
      (existing !== undefined && this.hasWrongSavedOwner(existing.name, existing.server)) ||
      (currentOwner !== undefined && this.hasWrongSavedOwner(item.name, currentOwner))
    );
  }

  private updatesFrozenCatalog(
    item: CatalogTool,
    firstVerified: ReadonlySet<string>,
    active: ReadonlySet<string>,
  ): boolean {
    return (
      item.demoted ||
      this.repairsSavedOwnership(item) ||
      ((item.exposure !== "pinned" || firstVerified.has(item.selection.server)) &&
        !this.isFrozenRegistration(item, active))
    );
  }

  private syncDeferredOnly(
    resolved: readonly CatalogTool[],
    cache: MetadataCache | null,
    pendingPinServers: ReadonlySet<string>,
  ): DirectToolSpec[] {
    const active = new Set(this.pi.getActiveTools());
    const available = new Set(resolved.map((item) => key(item.selection)));
    const claimed = new Set(resolved.map((item) => item.name));
    const lost = new Set<string>();
    const firstVerified = new Set<string>();
    const gained = new Set<string>();
    const deactivated = new Set<string>();
    for (const server of this.pendingPinServers) {
      if (!pendingPinServers.has(server)) {
        this.pendingPinServers.delete(server);
        firstVerified.add(server);
      }
    }
    const pass: RegisterPassContext = {
      cache,
      claimedNames: claimed,
      active,
      servers: new Map(),
    };
    for (const item of resolved) {
      if (this.updatesFrozenCatalog(item, firstVerified, active)) {
        const change = this.register(item, pass);
        if (change.lost !== undefined) {
          lost.add(change.lost);
        }
        if (change.gained !== undefined) {
          gained.add(change.gained);
        }
        if (change.deactivated !== undefined) {
          deactivated.add(change.deactivated);
        }
      }
    }
    this.withdraw(available, true);
    this.deactivate(lost);
    this.deactivate(deactivated);
    if (firstVerified.size > 0) {
      this.activatePins(gained);
    }
    this.syncMetadataNames();
    const tools = this.registeredTools();
    return resolved
      .filter((item) => item.exposure === "pinned" && tools.has(item.name))
      .map((item) => item.spec);
  }

  syncDeferred: ToolLoader["syncDeferred"] = (config, cache, env, registerGateways) => {
    const { specs, pendingPinServers } = collectCatalog(
      config,
      cache,
      env,
      this.dependencies.getState,
    );
    const pins = this.syncDeferredOnly(this.resolveNames(specs, config), cache, pendingPinServers);
    registerGateways?.(pins);
  };

  sync: ToolLoader["sync"] = (config, cache, env, registerGateways) => {
    this.namespaceSummaries.clear();
    const { specs, pendingPinServers, serverTools } = collectCatalog(
      config,
      cache,
      env,
      this.dependencies.getState,
    );
    this.pendingPinServers = pendingPinServers;
    const resolved = this.resolveNames(specs, config);
    const active = new Set(this.pi.getActiveTools());
    const available = new Set(resolved.map((item) => key(item.selection)));
    const claimed = new Set(resolved.map((item) => item.name));
    const pass: RegisterPassContext = {
      cache,
      claimedNames: claimed,
      active,
      servers: new Map(),
    };
    const lost = new Set<string>();
    const gained = new Set<string>();
    const deactivated = new Set<string>();
    for (const item of resolved) {
      const change = this.register(item, pass);
      if (change.lost !== undefined) {
        lost.add(change.lost);
      }
      if (change.gained !== undefined) {
        gained.add(change.gained);
      }
      if (change.deactivated !== undefined) {
        deactivated.add(change.deactivated);
      }
    }
    this.withdraw(available, false);
    this.deactivate(lost);
    this.deactivate(deactivated);
    for (const name of lost) {
      this.settled.delete(name);
    }
    const pinned = resolved.filter((item) => item.exposure === "pinned");
    const registered = pinned.length > 0 ? this.registeredTools() : undefined;
    if (registered) {
      this.activatePins(gained, registered);
    }
    this.syncMetadataNames();
    const serverInstructions = new Map<string, string | undefined>();
    for (const server of serverTools.keys()) {
      serverInstructions.set(server, this.instructionsFor(server, cache));
    }
    this.lastSyncSnapshot = { config, serverTools, serverInstructions };
    const pins = registered
      ? pinned.filter((item) => registered.has(item.name)).map((item) => item.spec)
      : [];
    registerGateways?.(pins);
    return pins;
  };

  private serverMatchesSyncSnapshot(
    snap: NonNullable<Loader["lastSyncSnapshot"]>,
    state: McpExtensionState,
    server: string,
  ): boolean {
    const liveTools = state.toolMetadata.get(server);
    const syncedTools = snap.serverTools.get(server);
    if (liveTools === undefined ? (syncedTools?.length ?? 0) > 0 : liveTools !== syncedTools) {
      return false;
    }
    const liveInstructions = state.serverInstructions.get(server);
    return (
      liveInstructions === undefined || liveInstructions === snap.serverInstructions.get(server)
    );
  }

  isSyncedWithState: ToolLoader["isSyncedWithState"] = (state) => {
    const snap = this.lastSyncSnapshot;
    if (!snap || (snap.config !== state.config && !isDeepStrictEqual(snap.config, state.config))) {
      return false;
    }
    for (const [server, definition] of Object.entries(state.config.mcpServers)) {
      if (!isServerDisabled(definition) && !this.serverMatchesSyncSnapshot(snap, state, server)) {
        return false;
      }
    }
    return true;
  };

  codemodeNamespaces: ToolLoader["codemodeNamespaces"] = () => {
    if (this.cachedCodemodeNamespaces === undefined) {
      const namespaces = new Set<string>();
      for (const reg of this.registered.values()) {
        if (
          reg.exposure.kind === "codemode" ||
          reg.exposure.kind === "deferred" ||
          reg.exposure.kind === "pending"
        ) {
          namespaces.add(`mcp_${reg.server}`);
        }
      }
      this.cachedCodemodeNamespaces = namespaces;
    }
    return this.cachedCodemodeNamespaces;
  };

  isCodemodeReachable: ToolLoader["isCodemodeReachable"] = () => {
    if (this.codemodeReachable) {
      return true;
    }
    if (
      this.pi
        .getAllTools()
        .some((tool) => tool.name === "codemode" && tool.reachesTools !== undefined)
    ) {
      this.codemodeReachable = true;
      return true;
    }
    return false;
  };

  private hasExposure(exposure: UnpinnedToolExposure): boolean {
    for (const item of this.registered.values()) {
      if (
        item.exposure.kind === exposure ||
        (item.exposure.kind === "pending" && exposure === "deferred")
      ) {
        return true;
      }
    }
    return false;
  }

  activateDiscoverers: ToolLoader["activateDiscoverers"] = (manager) => {
    for (const [tool, exposure] of [
      ["tool_search", "deferred"],
      ["codemode", "codemode"],
    ] as const) {
      if (
        !this.settledDiscoverers.has(tool) &&
        this.hasExposure(exposure) &&
        activateDiscoveryTool(this.pi, manager, tool)
      ) {
        this.settledDiscoverers.add(tool);
        if (tool === "codemode") {
          this.codemodeReachable = true;
        }
      }
    }
  };

  warnIfCodemodeUnavailable: ToolLoader["warnIfCodemodeUnavailable"] = () => {
    if (
      this.hasExposure("codemode") &&
      !this.settledDiscoverers.has("codemode") &&
      !this.warnedCodemodeUnavailable
    ) {
      this.warnedCodemodeUnavailable = true;
      logger.warn("Some MCP tools require codemode, which is unavailable in this session.");
    }
  };

  settlePins: ToolLoader["settlePins"] = () => {
    this.settled.clear();
    this.settledDiscoverers.clear();
    this.warnedCodemodeUnavailable = false;
    const registered = this.registeredTools();
    for (const registration of this.registered.values()) {
      const exposure = registration.exposure;
      if (exposure.kind === "pending") {
        exposure.gained = false;
      }
      if (exposure.kind === "withdrawn" && exposure.pinned) {
        // Decided now: a prompt sent while the pin is withdrawn records it removed.
        exposure.resumes = !this.pinRemoved(registration.name, registered);
      }
    }
    this.activatePins(new Set(), registered);
  };

  serverForTool: ToolLoader["serverForTool"] = (name) => this.toolToServer.get(name);
}

export function createToolLoader(pi: ExtensionAPI, dependencies: LoaderDependencies): ToolLoader {
  const loader = new Loader(pi, dependencies);
  return {
    sync: loader.sync,
    syncDeferred: loader.syncDeferred,
    activateDiscoverers: loader.activateDiscoverers,
    warnIfCodemodeUnavailable: loader.warnIfCodemodeUnavailable,
    settlePins: loader.settlePins,
    serverForTool: loader.serverForTool,
    codemodeNamespaces: loader.codemodeNamespaces,
    isCodemodeReachable: loader.isCodemodeReachable,
    syncMetadataNames: loader.syncMetadataNames,
    isSyncedWithState: loader.isSyncedWithState,
  };
}
