import type { Socket } from "node:net";
import { deserialize, serialize } from "node:v8";
import { deserializeV8, serializeV8 } from "./terminal-worker-v8-codec.js";

const native = process.versions.v8 === "0.0.0";
const serializePayload = native ? serializeV8 : serialize;
const deserializePayload = native ? deserializeV8 : deserialize;

// Frames on the terminal worker socket: a 4-byte big-endian length, then a v8-serialized
// payload (the same structured-clone semantics the old fork IPC used with
// `serialization: "advanced"`). The frame format is part of the frozen envelope: every worker
// version must keep it.
const FRAME_HEADER_BYTES = 4;
const MAX_FRAME_BYTES = 256 * 1024 * 1024;

export class TerminalWorkerFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TerminalWorkerFrameError";
  }
}

export function encodeFrame(value: unknown): Buffer {
  const payload = serializePayload(value);
  if (payload.length > MAX_FRAME_BYTES) {
    throw new TerminalWorkerFrameError(
      `Terminal worker frame of ${payload.length} bytes is too large`,
    );
  }
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function readFrameLength(buffer: Buffer, offset: number): number {
  const length = buffer.readUInt32BE(offset);
  if (length > MAX_FRAME_BYTES) {
    throw new TerminalWorkerFrameError(`Terminal worker frame of ${length} bytes is too large`);
  }
  return length;
}

export class FrameDecoder {
  private readonly header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  private headerUsed = 0;
  private length: number | null = null;
  private payload: Buffer | null = null;
  private payloadUsed = 0;

  push(chunk: Buffer): unknown[] {
    const messages: unknown[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (this.length === null) {
        if (this.headerUsed === 0 && chunk.length - offset >= FRAME_HEADER_BYTES) {
          this.length = readFrameLength(chunk, offset);
          offset += FRAME_HEADER_BYTES;
        } else {
          const copied = chunk.copy(this.header, this.headerUsed, offset);
          offset += copied;
          this.headerUsed += copied;
          if (this.headerUsed < FRAME_HEADER_BYTES) break;
          this.length = readFrameLength(this.header, 0);
          this.headerUsed = 0;
        }
      }
      const remaining = this.length - this.payloadUsed;
      if (!this.payload && chunk.length - offset >= remaining) {
        messages.push(deserializePayload(chunk.subarray(offset, offset + remaining)));
        offset += remaining;
        this.length = null;
        continue;
      }
      const copied = Math.min(remaining, chunk.length - offset);
      if (copied === 0) break;
      this.appendPayload(chunk, offset, copied, this.length);
      offset += copied;
      if (this.payloadUsed === this.length) {
        messages.push(deserializePayload(this.payload!.subarray(0, this.length)));
        this.length = null;
        this.payload = null;
        this.payloadUsed = 0;
      }
    }
    return messages;
  }

  private appendPayload(chunk: Buffer, offset: number, copied: number, length: number): void {
    const needed = this.payloadUsed + copied;
    const capacity = this.payload?.length ?? 0;
    if (needed > capacity) {
      // The length is announced by the peer. Grow only as bytes actually arrive.
      const next = Buffer.allocUnsafe(Math.min(length, Math.max(needed, capacity * 2)));
      this.payload?.copy(next, 0, 0, this.payloadUsed);
      this.payload = next;
    }
    chunk.copy(this.payload!, this.payloadUsed, offset, offset + copied);
    this.payloadUsed = needed;
  }
}

export interface FramedSocket {
  readonly socket: Socket;
  send(message: unknown, callback?: (error: Error | null) => void): boolean;
  sendAndWait(message: unknown): Promise<void>;
  close(): void;
}

/**
 * Wraps a connected socket in length-prefixed frames. A malformed frame destroys the socket:
 * the peer is either not a terminal worker endpoint or is corrupt, and both end the session.
 */
export function attachFramedSocket(
  socket: Socket,
  onMessage: (message: unknown) => void,
): FramedSocket {
  const decoder = new FrameDecoder();
  socket.on("data", (chunk: Buffer) => {
    let messages: unknown[];
    try {
      messages = decoder.push(chunk);
    } catch (error) {
      socket.destroy(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    for (const message of messages) {
      if (socket.destroyed) return;
      onMessage(message);
    }
  });
  return {
    socket,
    send(message, callback) {
      if (socket.destroyed || !socket.writable) {
        callback?.(new Error("Terminal worker socket is closed"));
        return false;
      }
      let frame: Buffer;
      try {
        frame = encodeFrame(message);
      } catch (error) {
        callback?.(error instanceof Error ? error : new Error(String(error)));
        return false;
      }
      return socket.write(frame, (error) => callback?.(error ?? null));
    },
    sendAndWait(message) {
      return new Promise<void>((resolve, reject) => {
        this.send(message, (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
    close() {
      socket.end(() => socket.destroy());
    },
  };
}
