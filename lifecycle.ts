import { isServerDisabled, type ServerDefinition } from "./types.ts";
import type { McpServerManager } from "./server-manager.ts";
import { logger } from "./logger.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import { exponentialBackoffMs } from "./server-status.ts";
import { formatTerminalError, sanitizeTerminalText } from "./utils.ts";

export type ReconnectCallback = (serverName: string) => void;
export type ReconnectFailureCallback = (serverName: string, error: unknown) => void;

const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 30_000;
// Capping at 10x (5m at 30s) stops dead-daemon respawn loops.
const MAX_RECONNECT_BACKOFF_MULTIPLIER = 10;
// Node coerces larger setTimeout delays to 1 ms.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

interface ReconnectBackoff {
  failures: number;
  nextRetryAt: number;
}

export class McpLifecycleManager {
  private readonly keepAliveServers = new Map<string, ServerDefinition>();
  private readonly allServers = new Map<string, ServerDefinition>();
  private readonly serverSettings = new Map<string, { idleTimeout?: number }>();
  private readonly serverGenerations = new Map<string, number>();
  private readonly reconnectBackoff = new Map<string, ReconnectBackoff>();
  private readonly activeReconnects = new Map<string, Promise<void>>();
  private readonly activeIdleCloses = new Map<string, Promise<void>>();
  private readonly keepAliveCheckDeadlines = new Map<string, number>();
  private readonly idleDeferralDeadlines = new Map<string, number>();
  private globalIdleTimeout = 10 * 60 * 1000;
  private healthCheckIntervalMs = DEFAULT_HEALTH_CHECK_INTERVAL_MS;
  private healthCheckTimer: NodeJS.Timeout | undefined;
  private healthController: AbortController | undefined;
  private healthSignal: AbortSignal | undefined;
  private onReconnect: ReconnectCallback | undefined;
  private onReconnectFailure: ReconnectFailureCallback | undefined;
  private onIdleShutdown: ((serverName: string) => void) | undefined;
  private shutdownPromise: Promise<void> | undefined;
  /** The loop's own phase: armed by a session, disarmed by its abort or shutdown. */
  private phase: "idle" | "running" | "stopped" = "idle";
  private removeHealthAbortListener: (() => void) | undefined;

  private readonly manager: McpServerManager;
  private readonly hasPendingAuthForServer: (serverName: string) => boolean;

  constructor(manager: McpServerManager, hasPendingAuthForServer: (serverName: string) => boolean) {
    this.manager = manager;
    this.hasPendingAuthForServer = hasPendingAuthForServer;
  }

  setReconnectCallback(callback: ReconnectCallback): void {
    this.onReconnect = callback;
  }

  setReconnectFailureCallback(callback: ReconnectFailureCallback): void {
    this.onReconnectFailure = callback;
  }

  private bumpServerGeneration(name: string): number {
    const next = (this.serverGenerations.get(name) ?? 0) + 1;
    this.serverGenerations.set(name, next);
    return next;
  }

  private isCurrentKeepAlive(
    name: string,
    definition: ServerDefinition,
    generation: number,
  ): boolean {
    return (
      (this.serverGenerations.get(name) ?? 0) === generation &&
      this.keepAliveServers.get(name) === definition
    );
  }

  private isCurrentIdleServer(
    name: string,
    definition: ServerDefinition,
    generation: number,
  ): boolean {
    return (
      (this.serverGenerations.get(name) ?? 0) === generation &&
      this.allServers.get(name) === definition &&
      !this.keepAliveServers.has(name)
    );
  }

  markKeepAlive(name: string, definition: ServerDefinition): void {
    if (isServerDisabled(definition)) {
      return;
    }
    this.bumpServerGeneration(name);
    this.keepAliveServers.set(name, definition);
    this.resetReconnectBackoff(name);
  }

  resetReconnectBackoff(name: string): void {
    this.reconnectBackoff.delete(name);
    this.keepAliveCheckDeadlines.delete(name);
    this.scheduleNextTick();
  }

  registerServer(
    name: string,
    definition: ServerDefinition,
    settings?: { idleTimeout?: number },
  ): void {
    if (isServerDisabled(definition)) {
      return;
    }
    this.bumpServerGeneration(name);
    // The lifecycle keeps its own registry of definitions, captured at registration time;
    // a changed definition must be re-registered, not edited in place.
    this.allServers.set(name, definition);
    if (settings?.idleTimeout !== undefined) {
      this.serverSettings.set(name, settings);
    } else {
      this.serverSettings.delete(name);
    }
    this.idleDeferralDeadlines.delete(name);
    this.scheduleNextTick();
  }

  unregisterServer(name: string): void {
    this.bumpServerGeneration(name);
    this.allServers.delete(name);
    this.keepAliveServers.delete(name);
    this.serverSettings.delete(name);
    this.reconnectBackoff.delete(name);
    this.keepAliveCheckDeadlines.delete(name);
    this.idleDeferralDeadlines.delete(name);
    this.scheduleNextTick();
  }

  setGlobalIdleTimeout(minutes: number): void {
    this.globalIdleTimeout = minutes * 60 * 1000;
    this.idleDeferralDeadlines.clear();
    this.scheduleNextTick();
  }

  setIdleShutdownCallback(callback: (serverName: string) => void): void {
    this.onIdleShutdown = callback;
  }

  startHealthChecks(
    signalOrInterval?: AbortSignal | number,
    maybeIntervalMs = DEFAULT_HEALTH_CHECK_INTERVAL_MS,
  ): void {
    const signal = typeof signalOrInterval === "number" ? undefined : signalOrInterval;
    const intervalMs = typeof signalOrInterval === "number" ? signalOrInterval : maybeIntervalMs;
    this.disarmHealthChecks();
    this.healthCheckIntervalMs = intervalMs;
    this.phase = "running";
    if (signal?.aborted === true) {
      this.phase = "stopped";
      this.abortHealthController(signal.reason);
      return;
    }
    if (!this.healthController || this.healthController.signal.aborted) {
      this.healthController = new AbortController();
    }
    this.healthSignal = combineAbortSignals(this.healthController.signal, signal);
    const stop = () => {
      this.phase = "stopped";
      this.stopHealthLoop(signal?.reason);
    };
    signal?.addEventListener("abort", stop, { once: true });
    this.removeHealthAbortListener = () => signal?.removeEventListener("abort", stop);
    this.manager.setConnectionChangeListener(() => this.scheduleNextTick());
    this.scheduleNextTick();
  }

  private disarmHealthChecks(): void {
    clearTimeout(this.healthCheckTimer);
    this.healthCheckTimer = undefined;
    this.healthSignal = undefined;
    this.keepAliveCheckDeadlines.clear();
    this.idleDeferralDeadlines.clear();
    this.manager.setConnectionChangeListener(undefined);
    this.removeHealthAbortListener?.();
    this.removeHealthAbortListener = undefined;
  }

  private scheduleNextTick(): void {
    if (this.phase !== "running") {
      return;
    }
    clearTimeout(this.healthCheckTimer);
    this.healthCheckTimer = undefined;
    const delay = this.nextTickDelay(Date.now());
    if (delay !== undefined) {
      this.healthCheckTimer = setTimeout(
        () => {
          this.healthCheckTimer = undefined;
          this.tick(this.healthSignal);
        },
        Math.min(delay, MAX_TIMER_DELAY_MS),
      ).unref();
    }
  }

  private nextTickDelay(now: number): number | undefined {
    let delay = Number.POSITIVE_INFINITY;
    for (const name of this.keepAliveServers.keys()) {
      const next = this.keepAliveDelay(name, now);
      if (next !== undefined) {
        delay = Math.min(delay, next);
      }
    }
    for (const name of this.allServers.keys()) {
      const next = this.idleDelay(name, now);
      if (next !== undefined) {
        delay = Math.min(delay, next);
      }
    }
    return delay === Number.POSITIVE_INFINITY ? undefined : delay;
  }

  private anchorDeadline(deadlines: Map<string, number>, name: string, now: number): number {
    let deadline = deadlines.get(name);
    if (deadline === undefined) {
      deadline = now + this.healthCheckIntervalMs;
      deadlines.set(name, deadline);
    }
    return Math.max(0, deadline - now);
  }

  private keepAliveDelay(name: string, now: number): number | undefined {
    const definition = this.keepAliveServers.get(name);
    if (!definition || isServerDisabled(definition) || this.activeReconnects.has(name)) {
      this.keepAliveCheckDeadlines.delete(name);
      return undefined;
    }
    const status = this.manager.getConnection(name)?.status;
    if (status === "needs-auth") {
      this.keepAliveCheckDeadlines.delete(name);
      return undefined;
    }
    if (status === "connected") {
      this.keepAliveCheckDeadlines.delete(name);
      return undefined;
    }
    const backoff = this.reconnectBackoff.get(name);
    if (backoff) {
      return this.backoffDelay(name, backoff, now);
    }
    return this.anchorDeadline(this.keepAliveCheckDeadlines, name, now);
  }

  private backoffDelay(name: string, backoff: ReconnectBackoff, now: number): number {
    if (backoff.nextRetryAt > now) {
      this.keepAliveCheckDeadlines.delete(name);
      return backoff.nextRetryAt - now;
    }
    if (this.hasPendingAuthForServer(name)) {
      return this.anchorDeadline(this.keepAliveCheckDeadlines, name, now);
    }
    this.keepAliveCheckDeadlines.delete(name);
    return 0;
  }

  private idleDelay(name: string, now: number): number | undefined {
    if (this.keepAliveServers.has(name) || this.activeIdleCloses.has(name)) {
      this.idleDeferralDeadlines.delete(name);
      return undefined;
    }
    const timeout = this.getIdleTimeout(name);
    if (timeout <= 0) {
      this.idleDeferralDeadlines.delete(name);
      return undefined;
    }
    const connection = this.manager.getConnection(name);
    if (connection?.status === "connected") {
      return this.connectedIdleDelay(name, connection.lastUsedAt + timeout, now);
    }
    this.idleDeferralDeadlines.delete(name);
    return undefined;
  }

  private connectedIdleDelay(name: string, idleAt: number, now: number): number {
    if (idleAt > now) {
      this.idleDeferralDeadlines.delete(name);
      return idleAt - now;
    }
    const deferredUntil = this.idleDeferralDeadlines.get(name);
    if (deferredUntil !== undefined) {
      return Math.max(0, deferredUntil - now);
    }
    return 0;
  }

  private abortHealthController(reason?: unknown): void {
    const controller = this.healthController;
    this.healthController = undefined;
    if (controller && !controller.signal.aborted) {
      controller.abort(reason ?? new Error("MCP lifecycle health checks stopped"));
    }
  }

  private stopHealthLoop(reason?: unknown): void {
    this.disarmHealthChecks();
    this.abortHealthController(reason);
  }

  private isStopped(signal?: AbortSignal): boolean {
    return this.phase === "stopped" || signal?.aborted === true;
  }

  private needsReconnect(name: string, definition: ServerDefinition): boolean {
    if (isServerDisabled(definition)) {
      return false;
    }
    const status = this.manager.getConnection(name)?.status;
    if (status === "connected" || status === "needs-auth") {
      this.reconnectBackoff.delete(name);
      return false;
    }
    return true;
  }

  private shouldAttemptReconnect(name: string, definition: ServerDefinition, now: number): boolean {
    if (!this.needsReconnect(name, definition)) {
      return false;
    }
    const backoff = this.reconnectBackoff.get(name);
    if (backoff && now < backoff.nextRetryAt) {
      return false;
    }
    if (this.hasPendingAuthForServer(name)) {
      logger.debug(`Skipping reconnect for ${name} while OAuth authorization is pending`);
      return false;
    }
    return true;
  }

  private recordReconnectFailure(name: string): number {
    const failures = (this.reconnectBackoff.get(name)?.failures ?? 0) + 1;
    const baseMs = Math.max(1, this.healthCheckIntervalMs);
    const delayMs = exponentialBackoffMs(
      failures,
      baseMs,
      baseMs * MAX_RECONNECT_BACKOFF_MULTIPLIER,
    );
    this.reconnectBackoff.set(name, { failures, nextRetryAt: Date.now() + delayMs });
    return delayMs;
  }

  private async reconnect(
    name: string,
    definition: ServerDefinition,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const connection = await this.manager.connect(name, definition, signal);
      if (this.isStopped(signal) || !this.isCurrentKeepAlive(name, definition, generation)) {
        return;
      }
      if (connection.status !== "connected") {
        if (connection.status === "needs-auth") {
          this.reconnectBackoff.delete(name);
          logger.debug(`Keep-alive server ${name} requires OAuth authentication`);
        }
        return;
      }
      this.reconnectBackoff.delete(name);
      logger.debug(`Reconnected to ${name}`);
      this.onReconnect?.(name);
    } catch (error) {
      if (this.isStopped(signal) || !this.isCurrentKeepAlive(name, definition, generation)) {
        return;
      }
      const delayMs = this.recordReconnectFailure(name);
      try {
        this.onReconnectFailure?.(name, error);
      } catch (callbackError) {
        logger.debug(
          `MCP: Reconnect failure callback failed: ${formatTerminalError(callbackError)}`,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.debug(
        `MCP: Failed to reconnect to ${name}: ${sanitizeTerminalText(message)} (next retry in ${Math.round(delayMs / 1000)}s)`,
      );
    }
  }

  private tick(signal?: AbortSignal): void {
    if (this.isStopped(signal)) {
      return;
    }
    const now = Date.now();
    this.clearExpiredDeadlines(now);
    this.launchKeepAliveReconnects(signal, now);
    this.launchIdleShutdowns(signal);
    this.deferBusyIdleChecks(now);
    this.scheduleNextTick();
  }

  private clearExpiredDeadlines(now: number): void {
    for (const [name, deadline] of this.keepAliveCheckDeadlines) {
      if (deadline <= now) {
        this.keepAliveCheckDeadlines.delete(name);
      }
    }
    for (const [name, deadline] of this.idleDeferralDeadlines) {
      if (deadline <= now) {
        this.idleDeferralDeadlines.delete(name);
      }
    }
  }

  private deferBusyIdleChecks(now: number): void {
    for (const name of this.allServers.keys()) {
      if (this.keepAliveServers.has(name) || this.activeIdleCloses.has(name)) {
        continue;
      }
      const timeout = this.getIdleTimeout(name);
      if (timeout <= 0) {
        continue;
      }
      const connection = this.manager.getConnection(name);
      if (connection?.status === "connected" && connection.lastUsedAt + timeout <= now) {
        this.idleDeferralDeadlines.set(name, now + this.healthCheckIntervalMs);
      }
    }
  }

  private launchKeepAliveReconnects(signal: AbortSignal | undefined, now: number): void {
    for (const [name, definition] of this.keepAliveServers) {
      if (this.activeReconnects.has(name) || !this.shouldAttemptReconnect(name, definition, now)) {
        continue;
      }
      const generation = this.serverGenerations.get(name) ?? 0;
      const task = this.reconnect(name, definition, generation, signal)
        .catch((error: unknown) => {
          logger.debug(`MCP: Health check failed: ${formatTerminalError(error)}`);
        })
        .finally(() => {
          if (this.activeReconnects.get(name) === task) {
            this.activeReconnects.delete(name);
            this.scheduleNextTick();
          }
        });
      this.activeReconnects.set(name, task);
    }
  }

  private launchIdleShutdowns(signal?: AbortSignal): void {
    for (const [name, definition] of this.allServers) {
      if (this.keepAliveServers.has(name) || this.activeIdleCloses.has(name)) {
        continue;
      }
      const timeout = this.getIdleTimeout(name);
      if (timeout <= 0 || !this.manager.isIdle(name, timeout)) {
        continue;
      }
      const generation = this.serverGenerations.get(name) ?? 0;
      const task = this.closeIdleServer(name, definition, generation, signal)
        .catch((error: unknown) => {
          logger.debug(`MCP: Health check failed: ${formatTerminalError(error)}`);
        })
        .finally(() => {
          if (this.activeIdleCloses.get(name) === task) {
            this.activeIdleCloses.delete(name);
            this.scheduleNextTick();
          }
        });
      this.activeIdleCloses.set(name, task);
    }
  }

  private async closeIdleServer(
    name: string,
    definition: ServerDefinition,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.manager.close(name, "idle");
      if (this.isStopped(signal) || !this.isCurrentIdleServer(name, definition, generation)) {
        return;
      }
      this.onIdleShutdown?.(name);
    } catch (error) {
      if (!this.isStopped(signal) && this.isCurrentIdleServer(name, definition, generation)) {
        this.idleDeferralDeadlines.set(name, Date.now() + this.healthCheckIntervalMs);
      }
      logger.debug(`MCP: Health check failed: ${formatTerminalError(error)}`);
    }
  }

  private getIdleTimeout(name: string): number {
    const perServer = this.serverSettings.get(name)?.idleTimeout;
    if (perServer !== undefined) {
      return perServer * 60 * 1000;
    }
    return this.globalIdleTimeout;
  }

  async gracefulShutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shutdownPromise = this.shutdownOnce();
    return this.shutdownPromise;
  }

  private async shutdownOnce(): Promise<void> {
    this.phase = "stopped";
    this.stopHealthLoop(new Error("MCP lifecycle manager shut down"));
    await Promise.allSettled([
      ...this.activeReconnects.values(),
      ...this.activeIdleCloses.values(),
    ]);
    this.activeReconnects.clear();
    this.activeIdleCloses.clear();
    this.reconnectBackoff.clear();
    this.keepAliveCheckDeadlines.clear();
    this.idleDeferralDeadlines.clear();
    this.onReconnect = undefined;
    this.onReconnectFailure = undefined;
    this.onIdleShutdown = undefined;
    await this.manager.closeAll();
  }
}
