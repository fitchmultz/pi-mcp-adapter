import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DeferredSurfaceQueue,
  flushDeferredSurface,
  type DeferredSaveAction,
} from "./host-commands.ts";
import type { McpAdapterHost } from "./host-contract.ts";
import type { HostRuntimeServices, LoadedHostModules } from "./host-live-toggle.ts";
import type { MetadataCache } from "./metadata-cache.ts";
import type { McpExtensionState } from "./state.ts";
import type { McpConfig } from "./types.ts";

type CatalogHost = Pick<McpAdapterHost, "config" | "owner" | "state"> & {
  directToolsFrozen: boolean;
};

type CatalogSession = {
  readonly services: HostRuntimeServices | null;
  readonly modules: LoadedHostModules | null;
  readonly runtimeCacheEnabled: boolean | undefined;
  readonly sessionManager: ExtensionContext["sessionManager"] | undefined;
  readonly mode: ExtensionContext["mode"] | undefined;
};

/** Publishes the current session catalog and owns updates deferred during a save. */
export class HostRuntimeCatalog {
  readonly queue = new DeferredSurfaceQueue();
  private readonly host: CatalogHost;
  private readonly readSession: () => CatalogSession;
  private lastDiskRevision: string | undefined;
  private diskSyncSequence = 0;

  constructor(host: CatalogHost, readSession: () => CatalogSession) {
    this.host = host;
    this.readSession = readSession;
  }

  resetDiskRevision(): void {
    this.lastDiskRevision = undefined;
  }

  currentAgentDir(): string | undefined {
    const { modules, sessionManager } = this.readSession();
    return (
      modules?.registeredServers.explicitSessionAgentDir(sessionManager) ??
      this.host.state?.agentDir ??
      modules?.registeredServers.sessionAgentDir(sessionManager)
    );
  }

  get cacheEnabled(): boolean {
    return this.host.state?.metadataCacheEnabled ?? this.readSession().runtimeCacheEnabled ?? false;
  }

  async syncDiskCatalog(): Promise<void> {
    const session = this.readSession().services?.session;
    if (!session || !this.cacheEnabled) {
      return;
    }
    const agentDir = this.currentAgentDir();
    const revision =
      this.readSession().modules?.metadataCache.getMetadataCacheDiskRevision(agentDir);
    if (revision === this.lastDiskRevision) {
      return;
    }
    const owner = this.host.owner;
    const sequence = ++this.diskSyncSequence;
    const adoption = await session.adoptDiskCatalog(this.host.config, agentDir);
    if (!adoption || !session.isLiveOwner(owner)) {
      return;
    }
    if (sequence === this.diskSyncSequence) {
      this.lastDiskRevision = adoption.complete ? revision : undefined;
    }
    if (adoption.changed) {
      this.syncPromptCommands();
      this.syncDiscoveredTools();
    }
  }

  syncDiscoveredTools(): void {
    if (this.host.directToolsFrozen) {
      this.syncDeferredCatalog();
    } else {
      this.syncToolSurface();
    }
  }

  syncToolSurface(): void {
    const { services } = this.readSession();
    if (this.queue.defer("toolSync") || !services) {
      return;
    }
    services.syncToolsForState(this.host.state?.config ?? this.host.config, this.cacheEnabled);
    this.activateCatalogDiscovery();
  }

  syncCatalog(config: McpConfig, cache: MetadataCache | null): boolean {
    const { services } = this.readSession();
    if (this.queue.defer("toolSync") || !services) {
      if (services) {
        this.queue.addAction("settlePins");
      }
      return false;
    }
    services.syncToolsSurface(config, cache);
    services.toolLoader.settlePins();
    this.activateCatalogDiscovery();
    return true;
  }

  syncDeferredCatalog(): void {
    const { services } = this.readSession();
    if (!services) {
      return;
    }
    if (this.queue.defer("deferredSync")) {
      // Gateway names are local state, not Pi registrations. They must be ready for this call.
      services.toolLoader.syncMetadataNames();
      return;
    }
    services.syncDeferredCatalog(this.host.state?.config ?? this.host.config, this.cacheEnabled);
    this.activateCatalogDiscovery();
  }

  /** Once per session start or tree navigation, so a later live deselection is not undone. */
  activateCatalogDiscovery(): void {
    if (!this.queue.defer("activateToolSearch")) {
      this.readSession().services?.toolLoader.activateDiscoverers(
        this.readSession().sessionManager,
      );
    }
  }

  syncPromptCommands(): void {
    if (this.queue.defer("promptSync")) {
      return;
    }
    const config = this.host.state?.config ?? this.host.config;
    const { services, mode } = this.readSession();
    services?.prompts.syncFromState(
      config,
      services.session.surfaceCache(config, this.cacheEnabled, this.currentAgentDir()),
      mode === "print",
    );
  }

  refreshToggleSurface(state: McpExtensionState | null): void {
    this.syncPromptCommands();
    this.readSession().services?.skillsTracker?.handleStateUpdate(state);
    this.syncToolSurface();
  }

  onReconciledSurface(): void {
    this.syncPromptCommands();
    this.readSession().services?.skillsTracker?.handleStateUpdate(this.host.state);
    this.readSession().services?.serversPrompt.resetFrozen(this.host.directToolsFrozen);
    if (!this.host.directToolsFrozen) {
      this.syncToolSurface();
      if (this.host.config.settings?.freezeDirectTools === true) {
        this.host.directToolsFrozen = true;
      }
    } else {
      this.syncDeferredCatalog();
    }
  }

  flush(actions: ReadonlySet<DeferredSaveAction>): void {
    flushDeferredSurface(actions, {
      syncTools: () =>
        this.readSession().services?.syncToolsForState(
          this.host.state?.config ?? this.host.config,
          this.cacheEnabled,
        ),
      settlePins: () => this.readSession().services?.toolLoader.settlePins(),
      activateDiscovery: () => this.activateCatalogDiscovery(),
      syncDeferred: () => this.syncDeferredCatalog(),
      syncPrompts: () => this.syncPromptCommands(),
    });
  }

  settleAfterTreeNavigation(): void {
    if (!this.queue.defer("settlePins")) {
      this.readSession().services?.toolLoader.settlePins();
    }
    this.activateCatalogDiscovery();
  }
}
