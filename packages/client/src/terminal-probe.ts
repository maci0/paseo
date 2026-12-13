// Shared terminal-stage trace sink for the keystroke-latency probe.
//
// The e2e probe reads stage timestamps from a window-global array installed
// by init script. Producers in this package and in the app emulator publish
// through `emitTerminalStage` so every stage the probe summarizes has a real
// producer. With no sink installed (normal runs) the emit is one property
// read plus a null check, so it stays off the hot path.

export type TerminalProbeStage =
  | "daemon-client-binary-received"
  | "daemon-client-frame-decoded"
  | "daemon-client-terminal-emit"
  | "daemon-client-terminal-emitted"
  | "stream-controller-output"
  | "stream-controller-on-output"
  | "terminal-emulator-write-output"
  | "runtime-write-enqueued"
  | "runtime-operation-start"
  | "runtime-xterm-write"
  | "runtime-xterm-committed";

export interface TerminalProbeEvent {
  type: TerminalProbeStage;
  at: number;
  queueDepth?: number;
}

export type TerminalProbeSink = (event: TerminalProbeEvent) => void;

const SINK_KEY = "__paseoTerminalProbeSink";

interface TerminalProbeGlobal {
  [SINK_KEY]?: TerminalProbeSink;
}

function probeGlobal(): TerminalProbeGlobal | null {
  const host = globalThis as TerminalProbeGlobal;
  return typeof host === "object" && host !== null ? host : null;
}

export function emitTerminalStage(type: TerminalProbeStage, queueDepth?: number): void {
  const sink = probeGlobal()?.[SINK_KEY];
  if (typeof sink !== "function") {
    return;
  }
  try {
    sink(
      queueDepth === undefined
        ? { type, at: performance.now() }
        : { type, at: performance.now(), queueDepth },
    );
  } catch {
    // A passive probe sink must never interrupt delivery.
  }
}
