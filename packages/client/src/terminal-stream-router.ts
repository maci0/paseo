import {
  TerminalStreamOpcode,
  parseTerminalReplayMetadata,
  type TerminalStreamFrame,
} from "@getpaseo/protocol/binary-frames/terminal-wire";
import { emitTerminalStage } from "./terminal-probe.js";

const UTF8_DECODER = new TextDecoder();

export type TerminalReplayEvent =
  | { type: "begin"; rows?: number; cols?: number; retainedHistoryLines?: number }
  | { type: "data"; data: Uint8Array }
  | { type: "end" };

export type TerminalStreamEvent = { terminalId: string; subscriptionId: string } & (
  | { type: "output"; data: Uint8Array }
  | { type: "replay"; replay: TerminalReplayEvent }
);

const REPLAY_BEGIN_EVENT: TerminalReplayEvent = { type: "begin" };
const REPLAY_END_EVENT: TerminalReplayEvent = { type: "end" };

export class TerminalStreamRouter {
  private readonly slots = new Map<
    number,
    Set<{
      subscriptionId: string;
      terminalId: string;
      receive: (event: TerminalStreamEvent) => void;
    }>
  >();
  private readonly listeners = new Set<(event: TerminalStreamEvent) => void>();

  /** Passive wire diagnostics. App state consumes the registration's callback. */
  onEvent(handler: (event: TerminalStreamEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  attach(
    subscriptionId: string,
    terminalId: string,
    slot: number,
    receive: (event: TerminalStreamEvent) => void,
  ): () => void {
    const registration = { subscriptionId, terminalId, receive };
    const registrations = this.slots.get(slot) ?? new Set();
    registrations.add(registration);
    this.slots.set(slot, registrations);
    return () => {
      registrations.delete(registration);
      if (this.slots.get(slot) !== registrations) return;
      if (registrations.size === 0) this.slots.delete(slot);
    };
  }

  clearSlots(): void {
    this.slots.clear();
  }

  handleFrame(frame: TerminalStreamFrame): void {
    const registrations = this.slots.get(frame.slot);
    if (!registrations) return;
    const opcode = frame.opcode;
    for (const registration of registrations) {
      const subscriptionId = registration.subscriptionId;
      const terminalId = registration.terminalId;
      if (opcode === TerminalStreamOpcode.Output) {
        this.deliver(registration.receive, {
          subscriptionId,
          terminalId,
          type: "output",
          data: frame.payload,
        });
      } else if (opcode === TerminalStreamOpcode.Restore) {
        // COMPAT(terminalSingleRestore): added after v0.14.0; remove when ANSI host floor supports chunked replay after 2027-04-30.
        this.deliver(registration.receive, {
          subscriptionId,
          terminalId,
          type: "replay",
          replay: REPLAY_BEGIN_EVENT,
        });
        this.deliver(registration.receive, {
          subscriptionId,
          terminalId,
          type: "replay",
          replay: { type: "data", data: frame.payload },
        });
        this.deliver(registration.receive, {
          subscriptionId,
          terminalId,
          type: "replay",
          replay: REPLAY_END_EVENT,
        });
      } else if (opcode === TerminalStreamOpcode.ReplayBegin) {
        let raw: unknown;
        try {
          raw = JSON.parse(UTF8_DECODER.decode(frame.payload));
        } catch {
          return;
        }
        const metadata = parseTerminalReplayMetadata(raw);
        if (!metadata) return;
        this.deliver(registration.receive, {
          subscriptionId,
          terminalId,
          type: "replay",
          replay: { type: "begin", ...metadata },
        });
      } else if (opcode === TerminalStreamOpcode.ReplayData) {
        this.deliver(registration.receive, {
          subscriptionId,
          terminalId,
          type: "replay",
          replay: { type: "data", data: frame.payload },
        });
      } else if (opcode === TerminalStreamOpcode.ReplayEnd) {
        this.deliver(registration.receive, {
          subscriptionId,
          terminalId,
          type: "replay",
          replay: REPLAY_END_EVENT,
        });
      } else {
        return;
      }
    }
  }

  private deliver(receive: (event: TerminalStreamEvent) => void, event: TerminalStreamEvent): void {
    if (event.type === "output") {
      emitTerminalStage("daemon-client-terminal-emit");
      try {
        receive(event);
      } finally {
        emitTerminalStage("daemon-client-terminal-emitted");
      }
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          /* Passive diagnostics cannot interrupt delivery. */
        }
      }
      return;
    }
    receive(event);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* Passive diagnostics cannot interrupt delivery. */
      }
    }
  }
}
