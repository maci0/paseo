import type pino from "pino";
import type { SubscribeCheckoutDiffRequest, SessionOutboundMessage } from "./messages.js";
import type { WorkspaceGitService } from "./workspace-git-service.js";
import type { WorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { DiffReadError, DiffSubscriptions, type CommitFileRead } from "./diff/index.js";
import {
  DiffOpcode,
  materializeDiffFile,
  type DiffFrame,
  type DiffBegin,
  type DiffBody,
} from "@getpaseo/protocol/binary-frames/index";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import {
  CHECKOUT_DIFF_MAX_STRUCTURED_BYTES,
  resolveCheckoutDiffBase,
} from "../utils/checkout-git.js";
import { expandTilde } from "../utils/path.js";
import { toCheckoutError } from "./checkout-git-utils.js";

export type CheckoutDiffCompareInput = SubscribeCheckoutDiffRequest["compare"];
export type CheckoutDiffSnapshotPayload = Omit<
  Extract<SessionOutboundMessage, { type: "checkout_diff_update" }>["payload"],
  "subscriptionId"
>;
export interface CheckoutDiffMetrics {
  checkoutDiffTargetCount: number;
  checkoutDiffSubscriptionCount: number;
  checkoutDiffWatcherCount: number;
  checkoutDiffFallbackRefreshTargetCount: number;
}
export interface CheckoutDiffSubscriptionRequest {
  cwd: string;
  compare: CheckoutDiffCompareInput;
  signal?: AbortSignal;
}
export interface CheckoutDiffSubscription {
  initial: CheckoutDiffSnapshotPayload;
  unsubscribe(): void;
}

// COMPAT(diffSubscription): added in v0.15.0, remove after 2027-05-06.
// Old clients receive the same JSON snapshot while the shared engine owns reads and observation.
export class CheckoutDiffManager {
  readonly streams: DiffSubscriptions;
  private readonly paseoHome: string;
  constructor(options: {
    logger: pino.Logger;
    paseoHome: string;
    workspaceGitService: Pick<WorkspaceGitService, "requestWorkingTreeWatch">;
    workspaceRuntimeStore: WorkspaceRuntimeStore;
  }) {
    this.streams = new DiffSubscriptions(
      options.workspaceGitService,
      options.logger.child({ module: "checkout-diff" }),
    );
    this.paseoHome = options.paseoHome;
  }
  readCommitFile(input: CommitFileRead) {
    return this.streams.readCommitFile(input);
  }
  private buildCompare(cwd: string, baseRef: string, compare: CheckoutDiffCompareInput) {
    return {
      cwd,
      base: { kind: "rev" as const, rev: baseRef },
      checkoutBase:
        compare.mode === "uncommitted"
          ? undefined
          : { compare, paseoHome: this.paseoHome },
      head:
        compare.mode === "base"
          ? ({ kind: "rev" as const, rev: "HEAD" } as const)
          : ({ kind: "worktree" as const } as const),
      mergeBase: compare.mode !== "uncommitted",
      ignoreWhitespace: compare.ignoreWhitespace,
    };
  }
  async read(
    params: Omit<CheckoutDiffSubscriptionRequest, "signal">,
  ): Promise<CheckoutDiffSnapshotPayload> {
    const cwd = expandTilde(params.cwd);
    try {
      const baseRef = await resolveCheckoutDiffBase(cwd, params.compare, {
        paseoHome: this.paseoHome,
      });
      if (!baseRef) return { cwd, files: [], error: null };
      const result = await this.streams.readOnce(this.buildCompare(cwd, baseRef, params.compare), {
        preResolvedCheckoutBase: true,
      });
      if (result.kind === "active_target") {
        const subscription = await this.subscribe(params, () => {});
        await subscription.unsubscribe();
        return subscription.initial;
      }
      if (result.kind === "error") {
        return {
          cwd,
          files: [],
          error: toCheckoutError(new Error(result.error.message)),
          diffTooLarge: result.diffTooLarge,
        };
      }
      return legacySnapshotOneShot(cwd, result.files);
    } catch (error) {
      const checkoutError =
        error instanceof DiffReadError && error.code === "NOT_GIT_REPO"
          ? { code: error.code, message: error.message }
          : toCheckoutError(error);
      return { cwd, files: [], error: checkoutError };
    }
  }
  async subscribe(
    params: CheckoutDiffSubscriptionRequest,
    listener: (snapshot: CheckoutDiffSnapshotPayload) => void,
  ): Promise<CheckoutDiffSubscription> {
    const cwd = expandTilde(params.cwd);
    let resolveInitial!: (snapshot: CheckoutDiffSnapshotPayload) => void;
    const initial = new Promise<CheckoutDiffSnapshotPayload>((resolve) => {
      resolveInitial = resolve;
    });
    let delivered = false;
    let deliveredSnapshot: CheckoutDiffSnapshotPayload | null = null;
    let fileByteCache = new Map<string, { file: ParsedDiffFile; bytes: number }>();
    let pending: DiffBegin | null = null;
    let files = new Map<string, ParsedDiffFile>();
    let bodies = new Map<string, DiffBody>();
    const receive = async (frame: DiffFrame) => {
      if (params.signal?.aborted) return;
      if (frame.opcode === DiffOpcode.Begin) {
        pending = frame;
        bodies = new Map();
        return;
      }
      if (!pending || frame.revision !== pending.revision) return;
      if (frame.opcode === DiffOpcode.Bodies) {
        for (const body of frame.files) bodies.set(body.path, body);
        return;
      }
      if (frame.opcode !== DiffOpcode.End) return;
      let payload: CheckoutDiffSnapshotPayload;
      if (frame.error) {
        const message = frame.error.message;
        payload = {
          cwd,
          files: [],
          error: toCheckoutError(new Error(message)),
          diffTooLarge: frame.diffTooLarge,
        };
        files.clear();
        fileByteCache.clear();
      } else {
        const next = new Map<string, ParsedDiffFile>();
        const omitted = new Set(frame.omitted);
        for (const entry of pending.entries) {
          const previous = pending.baseRevision ? files.get(entry.path) : undefined;
          const body = bodies.get(entry.path) ?? null;
          const file = materializeDiffFile(entry, body, omitted.has(entry.path));
          if (!entry.body && previous && entry.content === "text" && !omitted.has(entry.path))
            file.hunks = previous.hunks;
          next.set(entry.path, file);
        }
        files = next;
        // Stream omissions remain file placeholders; the JSON budget rejects a legacy snapshot.
        const nextByteCache = new Map<string, { file: ParsedDiffFile; bytes: number }>();
        payload = legacySnapshot(cwd, [...next.values()], fileByteCache, nextByteCache);
        fileByteCache = nextByteCache;
      }
      pending = null;
      // The engine commits a revision per observed input change, including ones that only move the
      // resolved SHAs this snapshot omits. Old clients get a snapshot only when it differs.
      if (deliveredSnapshot !== null && snapshotsEqual(deliveredSnapshot, payload)) return;
      deliveredSnapshot = payload;
      if (delivered) listener(payload);
      else {
        delivered = true;
        resolveInitial(payload);
      }
    };
    try {
      const baseRef = await resolveCheckoutDiffBase(cwd, params.compare, {
        paseoHome: this.paseoHome,
      });
      if (!baseRef) return { initial: { cwd, files: [], error: null }, unsubscribe() {} };
      const subscription = await this.streams.subscribe(
        this.buildCompare(cwd, baseRef, params.compare),
        receive,
      );
      const unsubscribe = async () => {
        if (!delivered) {
          delivered = true;
          resolveInitial({
            cwd,
            files: [],
            error: toCheckoutError(new Error("Diff subscription cancelled")),
          });
        }
        params.signal?.removeEventListener("abort", unsubscribe);
        await subscription.release();
      };
      params.signal?.addEventListener("abort", unsubscribe, { once: true });
      if (params.signal?.aborted) {
        await subscription.release();
        throw new Error("Diff subscription cancelled");
      }
      await subscription.start();
      return { initial: await initial, unsubscribe };
    } catch (error) {
      const checkoutError =
        error instanceof DiffReadError && error.code === "NOT_GIT_REPO"
          ? { code: error.code, message: error.message }
          : toCheckoutError(error);
      return { initial: { cwd, files: [], error: checkoutError }, unsubscribe() {} };
    }
  }
  scheduleRefreshForCwd(cwd: string): Promise<void> {
    return this.streams.invalidateForCwd(expandTilde(cwd));
  }
  getMetrics(): CheckoutDiffMetrics {
    const metrics = this.streams.getMetrics();
    return {
      checkoutDiffTargetCount: metrics.targets,
      checkoutDiffSubscriptionCount: metrics.subscriptions,
      checkoutDiffWatcherCount: metrics.metadataObservers,
      checkoutDiffFallbackRefreshTargetCount: metrics.fallbackTargets,
    };
  }
  async dispose(): Promise<void> {
    await this.streams.close();
  }
}

function lineJsonUpperBound(line: ParsedDiffFile["hunks"][number]["lines"][number]): number {
  let upper = 64 + 6 * line.content.length;
  const tokens = line.tokens;
  if (!tokens) return upper;
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t]!;
    upper += 36 + 6 * (token.text.length + (token.style?.length ?? 0));
  }
  return upper;
}

// Sound upper bound on UTF-8 JSON bytes (every UTF-16 code unit encodes to <= 6 JSON bytes).
function exceedsStructuredJsonUpperBound(files: ParsedDiffFile[]): boolean {
  let upper = 2;
  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    upper += 200 + 6 * (file.path.length + (file.oldPath?.length ?? 0));
    const hunks = file.hunks;
    for (let h = 0; h < hunks.length; h++) {
      upper += 160;
      const lines = hunks[h]!.lines;
      for (let l = 0; l < lines.length; l++) {
        upper += lineJsonUpperBound(lines[l]!);
      }
    }
    if (upper > CHECKOUT_DIFF_MAX_STRUCTURED_BYTES) return true;
  }
  return false;
}

function legacySnapshotOneShot(
  cwd: string,
  files: ParsedDiffFile[],
): CheckoutDiffSnapshotPayload {
  if (!exceedsStructuredJsonUpperBound(files)) {
    return { cwd, files, error: null };
  }
  let bytes = 2;
  for (let index = 0; index < files.length; index++) {
    bytes += Buffer.byteLength(JSON.stringify(files[index]!)) + Number(index > 0);
    if (bytes > CHECKOUT_DIFF_MAX_STRUCTURED_BYTES) {
      return legacyTooLarge(cwd);
    }
  }
  return { cwd, files, error: null };
}

function legacySnapshot(
  cwd: string,
  files: ParsedDiffFile[],
  prevByteCache: Map<string, { file: ParsedDiffFile; bytes: number }>,
  nextByteCache: Map<string, { file: ParsedDiffFile; bytes: number }>,
): CheckoutDiffSnapshotPayload {
  let bytes = 2;
  for (let index = 0; index < files.length; index++) {
    const file = files[index]!;
    const cached = prevByteCache.get(file.path);
    const fileBytes =
      cached && diffFilesEqual(cached.file, file)
        ? cached.bytes
        : Buffer.byteLength(JSON.stringify(file));
    nextByteCache.set(file.path, { file, bytes: fileBytes });
    bytes += fileBytes + Number(index > 0);
    if (bytes > CHECKOUT_DIFF_MAX_STRUCTURED_BYTES) {
      return legacyTooLarge(cwd);
    }
  }
  return { cwd, files, error: null };
}

function legacyTooLarge(cwd: string): CheckoutDiffSnapshotPayload {
  return {
    cwd,
    files: [],
    diffTooLarge: true,
    error: toCheckoutError(new Error("Diff too large to display")),
  };
}

function snapshotsEqual(a: CheckoutDiffSnapshotPayload, b: CheckoutDiffSnapshotPayload): boolean {
  if (a.cwd !== b.cwd) return false;
  if (Boolean(a.diffTooLarge) !== Boolean(b.diffTooLarge)) return false;
  if (a.diffTooLarge !== b.diffTooLarge) return false;
  if (a.error !== b.error) {
    if (!a.error || !b.error) return false;
    if (a.error.code !== b.error.code || a.error.message !== b.error.message) return false;
  }
  const filesA = a.files;
  const filesB = b.files;
  if (filesA === filesB) return true;
  if (filesA.length !== filesB.length) return false;
  for (let i = 0; i < filesA.length; i += 1) {
    if (!diffFilesEqual(filesA[i]!, filesB[i]!)) return false;
  }
  return true;
}

function diffFilesEqual(a: ParsedDiffFile, b: ParsedDiffFile): boolean {
  if (a === b) return true;
  if (
    a.path !== b.path ||
    a.oldPath !== b.oldPath ||
    a.isNew !== b.isNew ||
    a.isDeleted !== b.isDeleted ||
    a.additions !== b.additions ||
    a.deletions !== b.deletions ||
    a.status !== b.status
  ) {
    return false;
  }
  return hunksEqual(a.hunks, b.hunks);
}

function hunksEqual(hunksA: ParsedDiffFile["hunks"], hunksB: ParsedDiffFile["hunks"]): boolean {
  if (hunksA === hunksB) return true;
  if (hunksA.length !== hunksB.length) return false;
  for (let i = 0; i < hunksA.length; i += 1) {
    const ha = hunksA[i]!;
    const hb = hunksB[i]!;
    if (ha === hb) continue;
    if (
      ha.oldStart !== hb.oldStart ||
      ha.oldCount !== hb.oldCount ||
      ha.newStart !== hb.newStart ||
      ha.newCount !== hb.newCount ||
      !linesEqual(ha.lines, hb.lines)
    ) {
      return false;
    }
  }
  return true;
}

function linesEqual(
  linesA: ParsedDiffFile["hunks"][number]["lines"],
  linesB: ParsedDiffFile["hunks"][number]["lines"],
): boolean {
  if (linesA === linesB) return true;
  if (linesA.length !== linesB.length) return false;
  for (let j = 0; j < linesA.length; j += 1) {
    const la = linesA[j]!;
    const lb = linesB[j]!;
    if (la === lb) continue;
    if (la.type !== lb.type || la.content !== lb.content || !tokensEqual(la.tokens, lb.tokens)) {
      return false;
    }
  }
  return true;
}

function tokensEqual(
  ta: ParsedDiffFile["hunks"][number]["lines"][number]["tokens"],
  tb: ParsedDiffFile["hunks"][number]["lines"][number]["tokens"],
): boolean {
  if (ta === tb) return true;
  if (!ta || !tb || ta.length !== tb.length) return false;
  for (let k = 0; k < ta.length; k += 1) {
    if (ta[k]!.text !== tb[k]!.text || ta[k]!.style !== tb[k]!.style) return false;
  }
  return true;
}
