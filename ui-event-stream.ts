import type { ServerResponse } from "node:http";
import { getUiStreamHostContext, getVisualizationStreamEnvelope } from "./ui-stream-types.ts";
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

function streamEnvelope(payload: unknown): ReturnType<typeof getVisualizationStreamEnvelope> {
  return getVisualizationStreamEnvelope(
    isUiJsonObject(payload) ? payload.structuredContent : undefined,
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
  private toolInput: { event: UiEvent; arguments: Record<string, unknown> } | undefined;

  constructor(hostContext: UiHostContext) {
    const initial = getUiStreamHostContext(hostContext);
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

  private replayPlan(lastEventId: string | undefined): {
    cursorId: number;
    before: UiEvent[];
    awaitingCheckpoint: boolean;
  } {
    const parsedLastId =
      lastEventId !== undefined && lastEventId !== "" ? Number(lastEventId) : Number.NaN;
    const input = this.toolInput?.event;
    if (Number.isFinite(parsedLastId)) {
      if (!this.isContiguousAfter(parsedLastId)) {
        return this.recoveryPlan(parsedLastId, input);
      }
      return this.resumeReplayPlan(parsedLastId, input);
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

  private resumeReplayPlan(
    parsedLastId: number,
    input: UiEvent | undefined,
  ): { cursorId: number; before: UiEvent[]; awaitingCheckpoint: boolean } {
    const before: UiEvent[] = [];
    if (input !== undefined && input.id > parsedLastId && !this.inputRetained(input)) {
      before.push(input);
    }
    const cursorId =
      before.length > 0 ? Math.max(parsedLastId, input?.id ?? parsedLastId) : parsedLastId;
    return { cursorId, before, awaitingCheckpoint: false };
  }

  private freshReplayPlan(input: UiEvent | undefined): {
    cursorId: number;
    before: UiEvent[];
    awaitingCheckpoint: boolean;
  } {
    const checkpointIndex = this.latestCheckpointIndex();
    const checkpoint = Math.max(0, checkpointIndex);
    const entries = this.eventLog
      .slice(checkpoint)
      .filter((entry) => input === undefined || entry.id >= input.id);
    if (this.startsFreshChain(entries, checkpointIndex, input) && this.isContiguous(entries)) {
      return this.chainPlan(entries, input);
    }
    const snapshotIndex = this.latestSnapshotIndex();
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
    return this.awaitCheckpointPlan(input);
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

  private recoveryPlan(
    parsedLastId: number,
    input: UiEvent | undefined,
  ): { cursorId: number; before: UiEvent[]; awaitingCheckpoint: boolean } {
    const snapshotIndex = this.latestSnapshotIndex();
    if (snapshotIndex >= 0) {
      const entry = this.eventLog[snapshotIndex];
      const entries = this.eventLog.slice(snapshotIndex);
      if (entry !== undefined && entry.id > parsedLastId && this.isContiguous(entries)) {
        return this.chainPlan(entries, input, parsedLastId);
      }
    }
    return this.awaitCheckpointPlan(input, parsedLastId);
  }

  private chainPlan(
    entries: UiEvent[],
    input: UiEvent | undefined,
    parsedLastId?: number,
  ): { cursorId: number; before: UiEvent[]; awaitingCheckpoint: boolean } {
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
  ): {
    cursorId: number;
    before: UiEvent[];
    awaitingCheckpoint: boolean;
  } {
    const before: UiEvent[] = [];
    if (input !== undefined && (parsedLastId === undefined || input.id > parsedLastId)) {
      before.push(input);
    }
    const minimumSnapshotId =
      parsedLastId === undefined ? (input?.id ?? 0) : Math.max(parsedLastId + 1, input?.id ?? 0);
    const snapshot = this.latestCoherentSnapshot(minimumSnapshotId);
    if (snapshot !== undefined && snapshot.id !== input?.id) {
      before.push(snapshot);
    }
    return {
      cursorId: this.eventLog.at(-1)?.id ?? this.nextId - 1,
      before,
      awaitingCheckpoint: true,
    };
  }

  private isContiguous(entries: UiEvent[]): boolean {
    for (let index = 1; index < entries.length; index += 1) {
      const previous = entries[index - 1];
      const entry = entries[index];
      if (previous !== undefined && entry !== undefined && entry.id !== previous.id + 1) {
        return false;
      }
    }
    return true;
  }

  private latestSnapshotIndex(): number {
    for (let index = this.eventLog.length - 1; index >= 0; index -= 1) {
      const entry = this.eventLog[index];
      if (entry !== undefined && this.isSnapshotEvent(entry)) {
        return index;
      }
    }
    return -1;
  }

  private latestCoherentSnapshot(minimumId: number): UiEvent | undefined {
    for (let index = this.eventLog.length - 1; index >= 0; index -= 1) {
      const entry = this.eventLog[index];
      if (entry !== undefined && entry.id >= minimumId && this.isSnapshotEvent(entry)) {
        return entry;
      }
    }
    return undefined;
  }

  private isSnapshotEvent(entry: UiEvent): boolean {
    const frameType = streamEnvelope(entry.payload)?.frameType;
    return (
      frameType === "checkpoint" ||
      frameType === "final" ||
      entry.name === "tool-input" ||
      entry.name === "tool-result"
    );
  }

  private isTerminalSessionComplete(entry: UiEvent): boolean {
    const payloadType = isUiJsonObject(entry.payload) ? entry.payload.type : undefined;
    return entry.name === "session-complete" || payloadType === "session-complete";
  }

  private inputRetained(input: UiEvent): boolean {
    return this.eventLog.some((entry) => entry.id === input.id);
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

  private latestCheckpointIndex(): number {
    for (let index = this.eventLog.length - 1; index >= 0; index -= 1) {
      const entry = this.eventLog[index];
      if (!entry) {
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
    this.summary ??= { streamId: envelope.streamId, mode: "eager", frames: 0, phases: [] };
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
