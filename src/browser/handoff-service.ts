import { randomBytes } from "node:crypto";
import type {
  BrowserHandoffKind,
  BrowserHandoffResolveInput,
  BrowserHandoffView,
} from "./types.js";

export type HandoffEventHub = {
  readonly broadcast: (event: "browser.handoff.requested" | "browser.handoff.resolved", data: unknown) => void;
};

export type BrowserHandoffServiceDeps = {
  readonly hub: HandoffEventHub;
  /** Latest page screenshot as a `data:` URL (PNG/JPEG base64); may return null. */
  readonly snapshot?: () => Promise<string | null>;
  /** Current page URL for the handoff card; defaults to an empty string. */
  readonly url?: () => string;
  /** Mirror of the pending handoff into the browser status snapshot (sessions.setPendingHandoff). */
  readonly setPendingHandoff?: (view: BrowserHandoffView | null) => void;
  readonly now?: () => number;
};

export type BrowserHandoffRequest = {
  readonly kind: BrowserHandoffKind;
  readonly title: string;
  readonly message: string;
  readonly codeHint?: string;
  readonly subagentId?: string | null;
};

export class HandoffNotFoundError extends Error {
  readonly code = "HANDOFF_NOT_FOUND";
  constructor(handoffId: string) {
    super(`Unknown or already resolved handoff: ${handoffId}`);
    this.name = "HandoffNotFoundError";
  }
}

type PendingHandoff = {
  view: BrowserHandoffView;
  settle: (input: BrowserHandoffResolveInput) => void;
};

/**
 * Pending human-verification handoffs for the single managed browser.
 *
 * A handoff parks a browser sub-agent on QR scans, verification codes and CAPTCHA challenges:
 * the sub-agent's own timeout is paused via `subscribeWaitActive` (same WaitSource contract as
 * `ApprovalService`), the owner resolves it from the UI, and `requestHandoff` settles with the
 * chosen action. It never answers the challenge itself.
 */
export class BrowserHandoffService {
  private readonly deps: BrowserHandoffServiceDeps;
  private readonly pending = new Map<string, PendingHandoff>();
  private readonly waitListeners = new Set<(waiting: boolean) => void>();

  constructor(deps: BrowserHandoffServiceDeps) {
    this.deps = deps;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  subscribeWaitActive(listener: (waiting: boolean) => void): () => void {
    this.waitListeners.add(listener);
    return () => {
      this.waitListeners.delete(listener);
    };
  }

  pendingHandoff(): BrowserHandoffView | null {
    const first = this.pending.values().next().value;
    return first === undefined ? null : first.view;
  }

  /**
   * Broadcast `browser.handoff.requested` and suspend until the owner resolves the handoff or
   * `abortAll` settles it. Resolves with the action the owner chose.
   */
  async requestHandoff(input: BrowserHandoffRequest): Promise<BrowserHandoffResolveInput> {
    const now = this.deps.now?.() ?? Date.now();
    let snapshotDataUrl: string | null = null;
    if (this.deps.snapshot !== undefined) {
      snapshotDataUrl = await this.deps.snapshot().catch(() => null);
    }
    const view: BrowserHandoffView = {
      id: `hof_${randomBytes(6).toString("hex")}`,
      subagentId: input.subagentId ?? null,
      kind: input.kind,
      title: input.title,
      message: input.message,
      url: this.deps.url?.() ?? "",
      ...(input.codeHint === undefined ? {} : { codeHint: input.codeHint }),
      snapshotDataUrl,
      createdAt: new Date(now).toISOString(),
      status: "pending",
    };

    const outcome = new Promise<BrowserHandoffResolveInput>((resolvePromise) => {
      const entry: PendingHandoff = {
        get view() {
          return view;
        },
        settle: (resolution) => resolvePromise(resolution),
      };
      this.pending.set(view.id, entry);
    });

    this.notifyWait();
    this.deps.setPendingHandoff?.(view);
    this.deps.hub.broadcast("browser.handoff.requested", { handoff: view });
    return outcome;
  }

  /** Settle a pending handoff; throws HANDOFF_NOT_FOUND when the id is unknown or settled. */
  resolve(handoffId: string, input: BrowserHandoffResolveInput): BrowserHandoffView {
    const entry = this.pending.get(handoffId);
    if (entry === undefined) throw new HandoffNotFoundError(handoffId);
    return this.settle(entry, input);
  }

  /** Abort every pending handoff; sub-agents waiting on them resume with `{ action: "abort" }`. */
  abortAll(reason?: string): void {
    for (const entry of [...this.pending.values()]) {
      this.settle(entry, { action: "abort", ...(reason === undefined ? {} : { reason }) });
    }
  }

  private settle(entry: PendingHandoff, input: BrowserHandoffResolveInput): BrowserHandoffView {
    this.pending.delete(entry.view.id);
    const resolved: BrowserHandoffView = {
      ...entry.view,
      status: input.action === "abort" ? "aborted" : "resolved",
    };
    entry.settle(input);
    if (this.pending.size === 0) this.deps.setPendingHandoff?.(null);
    this.deps.hub.broadcast("browser.handoff.resolved", { handoffId: entry.view.id, action: input.action });
    this.notifyWait();
    return resolved;
  }

  private notifyWait(): void {
    const waiting = this.pending.size > 0;
    for (const listener of [...this.waitListeners]) listener(waiting);
  }
}
