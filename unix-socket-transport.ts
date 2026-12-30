import { createConnection, type Socket } from "node:net";
import {
  ReadBuffer,
  serializeMessage,
  type Transport,
  type JSONRPCMessage,
} from "@modelcontextprotocol/client";

/** MCP JSONL transport for an explicitly configured Unix-domain socket. */
export class UnixSocketClientTransport implements Transport {
  private socket: Socket | undefined;
  private closePromise: Promise<void> | undefined;
  private readonly readBuffer = new ReadBuffer();

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private readonly socketPath: string;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  async start(): Promise<void> {
    if (this.closePromise) {
      throw new Error("UnixSocketClientTransport is closing");
    }
    if (this.socket) {
      throw new Error("UnixSocketClientTransport already started");
    }

    await new Promise<void>((resolve, reject) => {
      const socket = createConnection(this.socketPath);
      this.socket = socket;
      let settled = false;

      socket.once("connect", () => {
        if (!settled && this.isReceiving(socket)) {
          settled = true;
          resolve();
        }
      });
      socket.on("data", (chunk) => this.handleData(socket, chunk));
      socket.once("end", () => this.handleData(socket, "\n", true));
      socket.on("error", (error) => {
        if (!this.isReceiving(socket)) {
          return;
        }
        if (!settled) {
          settled = true;
          reject(error);
        }
        this.onerror?.(error);
      });
      socket.once("close", () => {
        if (this.socket !== socket) {
          return;
        }
        this.socket = undefined;
        this.closePromise = undefined;
        this.readBuffer.clear();
        if (!settled) {
          settled = true;
          reject(new Error("UnixSocketClientTransport closed before connecting"));
        }
        this.onclose?.();
      });
    });
  }

  private isReceiving(socket: Socket): boolean {
    return this.socket === socket && this.closePromise === undefined;
  }

  private handleData(socket: Socket, chunk: Buffer | string, final = false): void {
    let nextChunk: Buffer | string | undefined = chunk;
    while (this.isReceiving(socket)) {
      let message: JSONRPCMessage | null;
      try {
        if (nextChunk !== undefined) {
          this.readBuffer.append(nextChunk);
          nextChunk = undefined;
        }
        message = this.readBuffer.readMessage();
      } catch (error) {
        // EOF can leave an unfinished frame; do not turn that into a transport error.
        if (!final) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
          this.close().catch(() => {
            socket.destroy();
          });
        }
        return;
      }
      if (message === null) {
        return;
      }
      try {
        this.onmessage?.(message);
      } catch (error) {
        if (this.isReceiving(socket)) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        }
      }
    }
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    const socket = this.socket;
    if (!socket) {
      return Promise.resolve();
    }

    const closing = new Promise<void>((resolve) => {
      const timeout =
        socket.connecting || socket.destroyed
          ? undefined
          : setTimeout(() => socket.destroy(), 2_000).unref();
      socket.once("close", () => {
        clearTimeout(timeout);
        resolve();
      });
    }).finally(() => {
      if (this.closePromise === closing) {
        this.closePromise = undefined;
      }
    });
    this.closePromise = closing;
    if (socket.connecting) {
      socket.destroy();
    } else if (!socket.destroyed) {
      socket.end();
    }
    return closing;
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.destroyed || this.closePromise) {
      throw new Error("Unix socket is not connected");
    }

    await new Promise<void>((resolve, reject) => {
      socket.write(serializeMessage(message), (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }
}
