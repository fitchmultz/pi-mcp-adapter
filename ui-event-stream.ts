import type { ServerResponse } from "node:http";
import {
  getUiStreamHostContext,
  getVisualizationStreamEnvelope,
  type UiStreamMode,
} from "./ui-stream-types.ts";
import type { UiHostContext, UiStreamSummary } from "./types.ts";
import { isUiJsonObject } from "./ui-json.ts";

const MAX_EVENT_LOG = 128;
interface UiEvent {
  id: number;
  name: string;
  payload: unknown;
}
interface UiEventClient {
  res: ServerResponse;
  /** Every event with id <= cursorId was written or intentionally skipped. */
  cursorId: number;
  waitingForDrain: boolean;
  awaitingCheckpoint: boolean;
  onDrain: () => void;
}
interface ReplayPlan {
  cursorId: number;
  before: UiEvent[];
  awaitingCheckpoint: boolean;
}

function streamEnvelope(payload: unknown): ReturnType<typeof getVisualizationStreamEnvelope> {
  return getVisualizationStreamEnvelope(
    isUiJsonObject(payload) ? payload["structuredContent"] : undefined,
  );
}

function serializeEvent(entry: UiEvent): string {
  return `id: ${entry.id}\nevent: ${entry.name}\ndata: ${JSON.stringify(entry.payload)}\n\n`;
}

/** Ordered SSE delivery, replay checkpoints and stream summaries share one event log. */
export class UiEventStream {
  private readonly clients = new Map<ServerResponse, UiEventClient>();
  private readonly eventLog: UiEvent[] = [];
  private nextId = 1;
  private summary: UiStreamSummary | undefined;
  private streamMode: UiStreamMode | undefined;
  private toolInput: { event: UiEvent; arguments: Record<string, unknown> } | undefined;
  private replayBoundaryId: number | undefined;

  constructor(hostContext: UiHostContext) {
    const initial = getUiStreamHostContext(hostContext);
    this.streamMode = initial?.mode;
    if (initial) {
      this.summary = { streamId: initial.streamId, mode: initial.mode, frames: 0, phases: [] };
    }
  }

  push(name: string, payload: unknown): void {
    this.publish(name, payload);
  }

  setToolInput(args: Record<string, unknown>): void {
    this.toolInput = {
      event: this.publish("tool-input", { arguments: args }),
      arguments: args,
    };
  }

  getToolInput(): { arguments: Record<string, unknown>; eventId: number } | undefined {
    return this.toolInput
      ? { arguments: this.toolInput.arguments, eventId: this.toolInput.event.id }
      : undefined;
  }

  beginReplayBoundary(streamMode?: UiStreamMode): void {
    this.replayBoundaryId = this.nextId - 1;
    this.toolInput = undefined;
    this.summary = undefined;
    this.streamMode = streamMode;
  }

  hasClients(): boolean {
    return this.clients.size > 0;
  }

  private publish(name: string, payload: unknown): UiEvent {
    const entry = { id: this.nextId++, name, payload };
    this.eventLog.push(entry);
    this.updateSummary(payload);
    this.prune();
    for (const client of this.clients.values()) {
      if (!client.waitingForDrain) {
        this.flushClient(client);
      }
    }
    return entry;
  }

  private writeRaw(client: UiEventClient, chunk: string): boolean {
    const { res } = client;
    if (res.destroyed || res.writableEnded) {
      this.removeClient(res);
      return false;
    }
    try {
      if (!res.write(chunk)) {
        client.waitingForDrain = true;
        res.once("drain", client.onDrain);
        return false;
      }
      return true;
    } catch {
      this.removeClient(res);
      return false;
    }
  }

  private flushClient(client: UiEventClient): void {
    if (this.clients.get(client.res) !== client) {
      return;
    }
    const { res } = client;
    if (res.destroyed || res.writableEnded) {
      this.removeClient(res);
      return;
    }
    client.waitingForDrain = false;
    for (const entry of this.eventLog.slice()) {
      if (entry.id <= client.cursorId) {
        continue;
      }
      if (client.awaitingCheckpoint) {
        if (!this.isSnapshotEvent(entry) && !this.isTerminalSessionComplete(entry)) {
          client.cursorId = entry.id;
          continue;
        }
        client.awaitingCheckpoint = false;
      } else if (entry.id !== client.cursorId + 1) {
        this.dropLaggingClient(client);
        return;
      }
      try {
        const more = res.write(serializeEvent(entry));
        client.cursorId = entry.id;
        if (!more) {
          client.waitingForDrain = true;
          res.once("drain", client.onDrain);
          return;
        }
      } catch {
        this.removeClient(res);
        return;
      }
    }
  }

  private dropLaggingClient(client: UiEventClient): void {
    this.removeClient(client.res);
    try {
      client.res.end();
    } catch {
      // The peer may already have closed its socket.
    }
  }

  private removeClient(res: ServerResponse): void {
    const client = this.clients.get(res);
    if (client === undefined) {
      return;
    }
    res.off("drain", client.onDrain);
    this.clients.delete(res);
  }

  connect(res: ServerResponse, lastEventId: string | undefined): void {
    const plan = this.replayPlan(lastEventId);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const client: UiEventClient = {
      res,
      cursorId: plan.cursorId,
      waitingForDrain: false,
      awaitingCheckpoint: plan.awaitingCheckpoint,
      onDrain: () => this.flushClient(client),
    };
    this.clients.set(res, client);
    const opening = ": connected\n\n" + plan.before.map((entry) => serializeEvent(entry)).join("");
    if (!this.writeRaw(client, opening)) {
      return;
    }
    this.flushClient(client);
  }

  private parseLastEventId(lastEventId: string | undefined): number | undefined {
    if (lastEventId === undefined || !/^\d+$/.test(lastEventId)) {
      return undefined;
    }
    const parsed = Number(lastEventId);
    if (!Number.isSafeInteger(parsed) || parsed >= this.nextId) {
      return undefined;
    }
    return parsed;
  }

  private replayPlan(lastEventId: string | undefined): ReplayPlan {
    const parsedLastId = this.parseLastEventId(lastEventId);
    const input = this.toolInput?.event;
    if (parsedLastId !== undefined) {
      if (!this.isContiguousAfter(parsedLastId)) {
        return this.recoveryPlan(parsedLastId, input);
      }
      return { cursorId: parsedLastId, before: [], awaitingCheckpoint: false };
    }
    return this.freshReplayPlan(input);
  }

  private isContiguousAfter(parsedLastId: number): boolean {
    let expected = parsedLastId + 1;
    for (const entry of this.eventLog) {
      if (entry.id <= parsedLastId) {
        continue;
      }
      if (entry.id !== expected) {
        return false;
      }
      expected = entry.id + 1;
    }
    return true;
  }

  private freshReplayPlan(input: UiEvent | undefined): ReplayPlan {
    const boundaryId = this.replayBoundaryId;
    if (boundaryId !== undefined) {
      const entries = this.eventLog.filter((entry) => entry.id > boundaryId);
      if (this.isContiguous(entries, boundaryId + 1)) {
        return this.chainPlan(entries, input);
      }
    }
    const minimumId = boundaryId === undefined ? 0 : boundaryId + 1;
    const checkpointIndex = this.latestCheckpointIndex(minimumId);
    let startIndex = checkpointIndex;
    if (startIndex < 0 && boundaryId === undefined) {
      startIndex = 0;
    }
    if (startIndex >= 0) {
      const entries = this.eventLog
        .slice(startIndex)
        .filter((entry) => input === undefined || entry.id >= input.id);
      if (this.startsFreshChain(entries, checkpointIndex, input) && this.isContiguous(entries)) {
        return this.chainPlan(entries, input);
      }
    }
    const snapshotIndex = this.latestSnapshotIndex(minimumId);
    if (snapshotIndex >= 0) {
      const snapshotEntry = this.eventLog[snapshotIndex];
      const snapshotEntries = this.eventLog.slice(snapshotIndex);
      if (
        snapshotEntry !== undefined &&
        (input === undefined || snapshotEntry.id >= input.id) &&
        this.isContiguous(snapshotEntries)
      ) {
        return this.chainPlan(snapshotEntries, input);
      }
    }
    return this.awaitCheckpointPlan(input, undefined, minimumId);
  }

  private startsFreshChain(
    entries: UiEvent[],
    checkpointIndex: number,
    input: UiEvent | undefined,
  ): boolean {
    if (entries.length === 0) {
      return true;
    }
    const firstId = entries[0]?.id;
    if (checkpointIndex < 0) {
      return firstId === (input?.id ?? 1);
    }
    const checkpoint = this.eventLog[checkpointIndex];
    if (checkpoint !== undefined && (input === undefined || checkpoint.id >= input.id)) {
      return true;
    }
    return firstId === input?.id;
  }

  private recoveryPlan(parsedLastId: number, input: UiEvent | undefined): ReplayPlan {
    const minimumId = this.replayBoundaryId === undefined ? 0 : this.replayBoundaryId + 1;
    const snapshotIndex = this.latestSnapshotIndex(minimumId);
    if (snapshotIndex >= 0) {
      const entry = this.eventLog[snapshotIndex];
      const entries = this.eventLog.slice(snapshotIndex);
      if (entry !== undefined && entry.id > parsedLastId && this.isContiguous(entries)) {
        return this.chainPlan(entries, input, parsedLastId);
      }
    }
    return this.awaitCheckpointPlan(input, parsedLastId, minimumId);
  }

  private chainPlan(
    entries: UiEvent[],
    input: UiEvent | undefined,
    parsedLastId?: number,
  ): ReplayPlan {
    const before: UiEvent[] = [];
    if (
      input !== undefined &&
      (parsedLastId === undefined || input.id > parsedLastId) &&
      !entries.some((entry) => entry.id === input.id)
    ) {
      before.push(input);
    }
    const first = entries[0];
    return {
      cursorId: first === undefined ? this.nextId - 1 : first.id - 1,
      before,
      awaitingCheckpoint: false,
    };
  }

  private awaitCheckpointPlan(
    input: UiEvent | undefined,
    parsedLastId?: number,
    minimumId = 0,
  ): ReplayPlan {
    const before: UiEvent[] = [];
    const inputId = input?.id;
    if (input !== undefined && input.id > (parsedLastId ?? minimumId - 1)) {
      before.push(input);
    }
    const minimumSnapshotId = Math.max(minimumId, inputId ?? 0, (parsedLastId ?? -1) + 1);
    const snapshot = this.eventLog[this.latestSnapshotIndex(minimumSnapshotId)];
    if (snapshot !== undefined && snapshot.id !== inputId) {
      before.push(snapshot);
    }
    const terminal = this.eventLog.findLast(
      (entry) => entry.id >= minimumSnapshotId && this.isTerminalSessionComplete(entry),
    );
    if (terminal !== undefined && !before.some((entry) => entry.id === terminal.id)) {
      before.push(terminal);
    }
    return {
      cursorId: this.eventLog.at(-1)?.id ?? this.nextId - 1,
      before,
      awaitingCheckpoint: true,
    };
  }

  private isContiguous(entries: UiEvent[], startId = entries[0]?.id ?? 0): boolean {
    return entries.every((entry, index) => entry.id === startId + index);
  }

  private latestSnapshotIndex(minimumId = 0): number {
    for (let index = this.eventLog.length - 1; index >= 0; index -= 1) {
      const entry = this.eventLog[index];
      if (entry !== undefined && entry.id >= minimumId && this.isSnapshotEvent(entry)) {
        return index;
      }
    }
    return -1;
  }

  private isSnapshotEvent(entry: UiEvent): boolean {
    const frameType = streamEnvelope(entry.payload)?.frameType;
    return (
      frameType === "checkpoint" ||
      frameType === "final" ||
      entry.name === "tool-input" ||
      entry.name === "tool-result" ||
      entry.name === "tool-cancelled"
    );
  }

  private isTerminalSessionComplete(entry: UiEvent): boolean {
    const payloadType = isUiJsonObject(entry.payload) ? entry.payload["type"] : undefined;
    return entry.name === "session-complete" || payloadType === "session-complete";
  }

  disconnect(res: ServerResponse): void {
    this.removeClient(res);
  }

  /** Probe connected SSE clients with a comment frame and drop dead sockets. */
  pingClients(): boolean {
    for (const client of this.clients.values()) {
      const { res } = client;
      if (res.destroyed || res.writableEnded || res.socket?.destroyed === true) {
        this.removeClient(res);
        continue;
      }
      if (!client.waitingForDrain) {
        this.writeRaw(client, ": keepalive\n\n");
      }
    }
    return this.clients.size > 0;
  }

  close(): void {
    const terminal = this.eventLog.findLast((entry) => this.isTerminalSessionComplete(entry));
    for (const [res, client] of this.clients) {
      if (terminal !== undefined) {
        this.flushPendingThrough(client, terminal);
      }
      this.removeClient(res);
      try {
        res.end();
      } catch {
        // A disconnected SSE peer cannot receive further completion bytes.
      }
    }
  }

  private flushPendingThrough(client: UiEventClient, terminal: UiEvent): void {
    for (const entry of this.eventLog) {
      if (entry.id <= client.cursorId) {
        continue;
      }
      if (entry.id > terminal.id) {
        break;
      }
      if (entry.id !== client.cursorId + 1) {
        client.awaitingCheckpoint = true;
      }
      if (client.awaitingCheckpoint) {
        if (!this.isSnapshotEvent(entry) && !this.isTerminalSessionComplete(entry)) {
          client.cursorId = entry.id;
          continue;
        }
        client.awaitingCheckpoint = false;
      }
      try {
        client.res.write(serializeEvent(entry));
        client.cursorId = entry.id;
      } catch {
        // A disconnected SSE peer cannot receive further pending frames.
        break;
      }
    }
  }

  getSummary(): UiStreamSummary | undefined {
    return this.summary ? { ...this.summary, phases: [...this.summary.phases] } : undefined;
  }

  private latestCheckpointIndex(minimumId = 0): number {
    for (let index = this.eventLog.length - 1; index >= 0; index -= 1) {
      const entry = this.eventLog[index];
      if (!entry || entry.id < minimumId) {
        continue;
      }
      const envelope = streamEnvelope(entry.payload);
      if (envelope?.frameType === "checkpoint" || envelope?.frameType === "final") {
        return index;
      }
    }
    return -1;
  }

  private prune(): void {
    if (this.eventLog.length <= MAX_EVENT_LOG) {
      return;
    }
    const checkpoint = this.latestCheckpointIndex();
    if (checkpoint > 0) {
      this.eventLog.splice(0, checkpoint);
    }
    if (this.eventLog.length > MAX_EVENT_LOG) {
      const excess = this.eventLog.length - MAX_EVENT_LOG;
      const preserveCheckpoint = this.latestCheckpointIndex() === 0;
      this.eventLog.splice(preserveCheckpoint ? 1 : 0, excess);
    }
  }

  private updateSummary(payload: unknown): void {
    const envelope = streamEnvelope(payload);
    if (!envelope) {
      return;
    }
    if (this.summary !== undefined && this.summary.streamId !== envelope.streamId) {
      this.summary = undefined;
    }
    this.summary ??= {
      streamId: envelope.streamId,
      mode: this.streamMode ?? "eager",
      frames: 0,
      phases: [],
    };
    this.summary.frames += 1;
    if (!this.summary.phases.includes(envelope.phase)) {
      this.summary.phases.push(envelope.phase);
    }
    this.summary.finalStatus = envelope.status;
    if (envelope.message !== undefined) {
      this.summary.lastMessage = envelope.message;
    } else {
      delete this.summary.lastMessage;
    }
  }
}
