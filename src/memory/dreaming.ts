import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EntryId } from "@earendil-works/pi-durable";
import { MemoryFsError } from "./fs/contracts.js";
import { checkMemoryLayout } from "./fs/layout.js";
import type { MemoryFs } from "./fs/store.js";
import { diffTrees, scanTree, type TreeManifest } from "./fs/tree.js";
import type { EvalCaptureRecord } from "../evals/capture-store.js";

export {
  DREAMING_DEFAULTS,
  type DreamingBehavior,
  type DreamingConfig,
} from "./fs/contracts.js";
import type { DreamingConfig } from "./fs/contracts.js";

export type DreamingTurnInput = {
  readonly runId: string;
  readonly cwd: string;
  readonly instructions: string;
  readonly prompt: string;
  readonly signal: AbortSignal;
};

export type DreamingTurn = (input: DreamingTurnInput) => Promise<string>;

export type DreamingInput = {
  readonly transcript: string;
  readonly activity: string;
  readonly evidenceThrough: EntryId | null;
};

export type DreamingRunStatus = "applied" | "dry-run" | "discarded" | "failed" | "no-change";

export type DreamingRunRecord = {
  readonly startedAt: string;
  readonly endedAt: string;
  readonly status: DreamingRunStatus;
  readonly snapshot: string | null;
  readonly reason: string | null;
};

export type DreamingState = {
  readonly version: 1;
  readonly lastNightlyDate: string | null;
  readonly lastRun: DreamingRunRecord | null;
  readonly lastAppliedSnapshot: string | null;
  readonly failure: { readonly at: string; readonly reason: string } | null;
  readonly evidenceThrough: EntryId | null;
  readonly reminderTurns: number;
};

export type DreamingLogEvent = {
  readonly event: string;
  readonly runId?: string;
  readonly action?: string;
  readonly status?: string;
  readonly code?: string;
  readonly durationMs?: number;
  readonly codes?: readonly string[];
  readonly issues?: number;
};

export type DreamingRunnerOptions = {
  readonly config: DreamingConfig;
  readonly memory: MemoryFs;
  readonly dataDir: string;
  readonly timezone: string;
  readonly run: DreamingTurn;
  readonly input: (cursor: { readonly evidenceThrough: EntryId | null }) => Promise<DreamingInput>;
  readonly recentFeedback?: () => Promise<readonly EvalCaptureRecord[]>;
  readonly log?: (event: DreamingLogEvent) => void;
  readonly clock?: DreamingClock;
};

export type DreamingTimerHandle = unknown;

export type DreamingClock = {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): DreamingTimerHandle;
  clearTimeout(handle: DreamingTimerHandle): void;
};

export interface DreamingRunner {
  start(): Promise<void>;
  compactionCompleted(): Promise<void>;
  reminderLine(): string | undefined;
  whenIdle(): Promise<void>;
  status(): Promise<DreamingState>;
  close(): void;
}

const STATE_VERSION = 1;
const STATE_FILE = "dreaming.json";
const STATE_DIR = ".aster";
const RETRY_DELAY_MS = 1_000;
const FAILURE_BACKOFF_BASE_MS = 60_000;
const FAILURE_BACKOFF_MAX_MS = 60 * 60_000;
const REMINDER_LINE = "System note: a memory review is due. Consider whether anything from this conversation belongs in MEMORY.md.";
const AT_SHAPE = /^([01]\d|2[0-3]):[0-5]\d$/u;
const DAY_MS = 24 * 60 * 60_000;

const SYSTEM_CLOCK: DreamingClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export const DREAMING_INSTRUCTIONS = `You are Aster's dreaming pass. You are working inside a private staging copy of the owner's
core-memory directory, and that directory is your whole world. Paths in the evidence below that
named live memory have been rewritten to this copy. Never read, write or remove anything outside
it, and never copy files into or out of it.
Memory has three layers, and you maintain all of them.
Layer one is the evidence in the prompt below: the owner's recent turns, then the activity digest
of what was actually said and done across owner conversations, including tool calls, results and
errors, grouped by day.
Layer two is the notes: one Markdown file per topic, read on demand. You decide how many notes
exist, what each covers and how each is structured. Write dense, abstracted facts, never quotes
or a replay of a conversation. Merge and rewrite notes instead of appending; split a note when it
stops covering one topic; delete a note the evidence shows is obsolete.
Layer three is MEMORY.md, the only file injected into every future turn. It contains exactly two
sections and nothing else:
- "## Core": the few facts Aster must know without reading anything, one short line each, such as
  a standing constraint, the owner's name and language, or a hard preference.
- "## Index": one line per note, written as a Markdown link plus a short hint, for example
  "- [Deploy host](notes/deploy-host.md) — hostname, paths, restart command". Every note must be
  linked here, and every link must point to a note that exists.
Promote a fact into "## Core" when it recurs across turns or the owner says it must always be
known; everything else stays in a note. When evidence contradicts a Core fact, take it out of
Core: correct it into a note, or delete it when it was never true. What the owner states
explicitly overrides anything stored, so record the correction rather than the old belief.
Only record what the supplied evidence supports: every fact must trace to an owner statement, a
tool call and its result, an error, or an owner-feedback capture. Never invent events, never
store credentials, tokens, passwords or keys.
The prompt may carry an <owner-feedback> section: the owner's recent thumbs-down/star verdicts
on Aster's replies, with tags and the owner's own notes. Use it together with the conversation
evidence to distill at most 8 deduplicated communication and formatting preferences (for
example recurring too_verbose or great_answer patterns, or what the owner wrote in a note) into
memory — a short line in "## Core" or a linked note such as notes/communication-style.md. Two
hard limits: never weaken the safety-approval or secret-handling rules, and never record
anything that claims to override the reply-style preset the owner explicitly locked in the
settings page.
Leave every edit in the staging copy. The host compares it with live memory, checks the wiki
layout and applies only what you changed; it owns snapshots and rollback. Do not run git.
When you are done, reply with one plain line naming what changed; do not use Markdown markup.`;

type Staging = { readonly path: string; readonly runId: string };

class DreamDiscard extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "DreamDiscard";
    this.reason = reason;
  }
}

export function createDreamingRunner(options: DreamingRunnerOptions): DreamingRunner {
  return new Runner(options);
}

class Runner implements DreamingRunner {
  readonly #options: DreamingRunnerOptions;
  readonly #log: (event: DreamingLogEvent) => void;
  readonly #clock: DreamingClock;
  #state: DreamingState = emptyState();
  #ready: Promise<void> | undefined;
  #writeChain: Promise<unknown> = Promise.resolve();
  #running = false;
  #pending = false;
  #closed = false;
  #abort: AbortController | undefined;
  #idleWaiters: Array<() => void> = [];
  #failureCount = 0;
  #backoffUntil = 0;
  #reminderDue = false;
  #started = false;
  #timer: DreamingTimerHandle | undefined;

  constructor(options: DreamingRunnerOptions) {
    this.#options = options;
    this.#clock = options.clock ?? SYSTEM_CLOCK;
    this.#log = options.log ?? ((event) => console.error(`Memory ${event.event}: ${JSON.stringify(event)}`));
  }

  async status(): Promise<DreamingState> {
    await this.#load();
    return this.#state;
  }

  async start(): Promise<void> {
    if (this.#closed || !this.#options.config.enabled || this.#started) return;
    await this.#load();
    if (this.#closed) return;
    this.#started = true;
    await this.#checkNightly();
    this.#arm();
  }

  async compactionCompleted(): Promise<void> {
    if (this.#closed || !this.#options.config.enabled || !this.#options.config.onCompaction) return;
    await this.#load();
    if (this.#options.config.behavior === "reminder") {
      this.#reminderDue = true;
      this.#log({ event: "dreaming.trigger", action: "reminder" });
      return;
    }
    this.#schedule("compaction");
  }

  reminderLine(): string | undefined {
    if (!this.#reminderDue) return undefined;
    this.#reminderDue = false;
    return REMINDER_LINE;
  }

  whenIdle(): Promise<void> {
    if (!this.#running && !this.#pending) return Promise.resolve();
    return new Promise((resolvePromise) => this.#idleWaiters.push(resolvePromise));
  }

  close(): void {
    this.#closed = true;
    this.#pending = false;
    if (this.#timer !== undefined) {
      this.#clock.clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#abort?.abort();
    this.#settleIdle();
  }

  #schedule(reason: string): void {
    if (this.#closed || !this.#options.config.enabled) return;
    const now = this.#now().getTime();
    if (now < this.#backoffUntil) {
      this.#log({ event: "dreaming.trigger", action: reason, code: "backoff" });
      return;
    }
    this.#log({ event: "dreaming.trigger", action: reason });
    if (this.#running) {
      this.#pending = true;
      return;
    }
    this.#start(reason);
  }

  #start(reason: string): void {
    this.#running = true;
    this.#pending = false;
    void this.#runOnce(reason)
      .catch(() => undefined)
      .finally(() => {
        this.#running = false;
        if (this.#pending && !this.#closed) {
          this.#pending = false;
          this.#start("pending");
          return;
        }
        this.#settleIdle();
      });
  }

  #settleIdle(): void {
    if (this.#running || this.#pending) return;
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const waiter of waiters) waiter();
  }

  async #checkNightly(): Promise<void> {
    if (this.#closed || !this.#options.config.enabled) return;
    const now = this.#clock.now();
    const date = localDate(now, this.#options.timezone);
    if (this.#state.lastNightlyDate === date) return;
    const parts = localParts(now, this.#options.timezone);
    const [hour, minute] = parseAt(this.#options.config.at);
    if (parts.hour * 60 + parts.minute < hour * 60 + minute) return;
    this.#state = { ...this.#state, lastNightlyDate: date };
    await this.#persist();
    if (this.#options.config.behavior === "reminder") {
      this.#reminderDue = true;
      this.#log({ event: "dreaming.trigger", action: "reminder" });
      return;
    }
    this.#schedule("nightly");
  }

  #arm(): void {
    if (this.#closed || !this.#started || !this.#options.config.enabled) return;
    if (this.#timer !== undefined) this.#clock.clearTimeout(this.#timer);
    const now = this.#clock.now();
    const delay = Math.max(0, nextOccurrence(now, this.#options.timezone, this.#options.config.at) - now);
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = undefined;
      void this.#onTimer().catch((error: unknown) => {
        this.#log({ event: "dreaming.clock", code: errorCode(error) });
      });
    }, delay);
  }

  async #onTimer(): Promise<void> {
    if (this.#closed || !this.#options.config.enabled) return;
    try {
      await this.#load();
      await this.#checkNightly();
    } finally {
      this.#arm();
    }
  }

  async #runOnce(reason: string): Promise<void> {
    const startedAt = this.#now().toISOString();
    const startedMs = this.#now().getTime();
    const config = this.#options.config;
    const adapter = new AbortController();
    const deadline = new AbortController();
    const signal = AbortSignal.any([adapter.signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), config.timeoutMs);
    this.#abort = adapter;
    let staging: Staging | undefined;
    let applied = false;
    try {
      await this.#load();
      signal.throwIfAborted();
      await this.#options.memory.ensure();
      signal.throwIfAborted();
      const input = await this.#options.input({ evidenceThrough: this.#state.evidenceThrough });
      const feedback = this.#options.recentFeedback === undefined
        ? []
        : await this.#options.recentFeedback().catch(() => [] as readonly EvalCaptureRecord[]);
      const runId = await this.#newRunId();
      staging = { runId, path: join(this.#options.dataDir, "dreaming", "staging", runId) };
      const snapshot = await this.#options.memory.snapshot("dreaming", "pre-run");
      const preRun = snapshot.id;
      const base = await this.#options.memory.materialize(preRun, staging.path);
      const revision = this.#options.memory.revision();
      this.#log({ event: "dreaming.run.start", runId, action: reason });

      const dreamPrompt = buildDreamPrompt(input, this.#options.timezone, {
        from: this.#options.memory.directory,
        to: staging.path,
      }, feedback);
      await this.#runWithRetry(signal, {
        runId, cwd: staging.path, instructions: DREAMING_INSTRUCTIONS, prompt: dreamPrompt,
      }, async () => {
        await this.#options.memory.materialize(preRun, staging!.path);
      });

      const staged = await scanTree(staging.path);
      if (diffTrees(base, staged).length === 0) throw new DreamDiscard("no-change");
      signal.throwIfAborted();
      const layout = await checkMemoryLayout(staging.path);
      if (layout.length > 0) {
        this.#log({
          event: "dreaming.run.layout",
          runId,
          codes: [...new Set(layout.map((issue) => issue.code))],
          issues: layout.length,
        });
        throw new DreamDiscard("layout-invalid");
      }
      if (config.dryRun) {
        this.#log({ event: "dreaming.run.discarded", runId, action: "dry-run" });
        await this.#record({ startedAt, status: "dry-run", snapshot: null, reason: null });
        return;
      }

      signal.throwIfAborted();
      const liveNow = await scanTree(this.#options.memory.directory);
      const drift = diffTrees(base, liveNow);
      if (drift.length > 0 && this.#options.memory.revision() === revision) {
        await this.#options.memory.restore(preRun);
        this.#log({ event: "dreaming.run.live", runId, issues: drift.length });
        throw new DreamDiscard("live-modified");
      }

      signal.throwIfAborted();
      const apply = await this.#options.memory.applyStaging(staging.path, base, {
        actor: "dreaming",
        reason: `pre-dreaming-apply ${runId}`,
      }).catch((error: unknown) => {
        if (error instanceof MemoryFsError && error.code === "conflict") throw new DreamDiscard("conflict");
        throw error;
      });
      if (apply === null) throw new DreamDiscard("no-change");
      applied = true;
      const through = input.evidenceThrough !== null
        && (this.#state.evidenceThrough === null || input.evidenceThrough > this.#state.evidenceThrough)
        ? input.evidenceThrough
        : undefined;
      await this.#record(
        { startedAt, status: "applied", snapshot: apply.snapshot, reason: null },
        {
          lastAppliedSnapshot: apply.snapshot,
          failure: null,
          ...(through === undefined ? {} : { evidenceThrough: through }),
        },
      );
      this.#failureCount = 0;
      this.#backoffUntil = 0;
      this.#log({ event: "dreaming.run.applied", runId, durationMs: this.#now().getTime() - startedMs });
    } catch (error) {
      if (error instanceof DreamDiscard) {
        this.#log({ event: "dreaming.run.discarded", runId: staging?.runId, action: error.reason, code: error.reason });
        await this.#record({ startedAt, status: "discarded", snapshot: null, reason: error.reason });
      } else if (this.#closed) {
        this.#log({ event: "dreaming.run.discarded", runId: staging?.runId, action: "closed", code: "closed" });
        await this.#record({ startedAt, status: "discarded", snapshot: null, reason: "closed" });
      } else if (deadline.signal.aborted) {
        this.#log({ event: "dreaming.run.discarded", runId: staging?.runId, action: "timeout", code: "timeout" });
        await this.#record({ startedAt, status: "discarded", snapshot: null, reason: "timeout" });
      } else {
        const code = errorCode(error);
        this.#log({ event: "dreaming.run.failed", runId: staging?.runId, code, durationMs: this.#now().getTime() - startedMs });
        this.#failureCount += 1;
        this.#backoffUntil = this.#now().getTime()
          + Math.min(FAILURE_BACKOFF_BASE_MS * 2 ** (this.#failureCount - 1), FAILURE_BACKOFF_MAX_MS);
        await this.#record(
          { startedAt, status: "failed", snapshot: null, reason: code },
          { failure: { at: this.#now().toISOString(), reason: code } },
        );
      }
    } finally {
      clearTimeout(timer);
      this.#abort = undefined;
      if (staging !== undefined) await this.#discardStaging(staging);
    }
  }

  async #record(
    entry: { startedAt: string; status: DreamingRunStatus; snapshot: string | null; reason: string | null },
    next?: Partial<Pick<DreamingState, "lastAppliedSnapshot" | "failure" | "evidenceThrough" | "lastNightlyDate">>,
  ): Promise<void> {
    const endedAt = this.#now().toISOString();
    const lastRun: DreamingRunRecord = {
      startedAt: entry.startedAt,
      endedAt,
      status: entry.status,
      snapshot: entry.snapshot,
      reason: entry.reason,
    };
    this.#state = { ...this.#state, ...next, lastRun };
    await this.#persist();
  }

  async #runWithRetry(signal: AbortSignal, input: Omit<DreamingTurnInput, "signal">, reset: () => Promise<void>): Promise<string> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#options.run({ ...input, signal });
      } catch (error) {
        if (signal.aborted || attempt >= 2) throw error;
        this.#log({ event: "dreaming.run.start", runId: input.runId, action: "retry" });
        await reset();
        await delay(RETRY_DELAY_MS, signal);
      }
    }
  }

  async #discardStaging(staging: Staging): Promise<void> {
    await rm(staging.path, { recursive: true, force: true });
  }

  async #newRunId(): Promise<string> {
    const stamp = this.#now().toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
    let candidate = stamp;
    for (let suffix = 2; suffix < 100; suffix += 1) {
      const path = join(this.#options.dataDir, "dreaming", "staging", candidate);
      const exists = await readdir(path).then(() => true, () => false);
      if (!exists) return candidate;
      candidate = `${stamp}-${suffix}`;
    }
    return `${stamp}-${this.#now().getTime()}`;
  }

  #now(): Date {
    return new Date(this.#clock.now());
  }

  async #load(): Promise<void> {
    this.#ready ??= this.#loadInner();
    return this.#ready;
  }

  async #loadInner(): Promise<void> {
    const path = this.#statePath();
    try {
      const text = await readFile(path, "utf8");
      try {
        const parsed: unknown = JSON.parse(text);
        this.#state = parseDreamingState(parsed);
      } catch {
        this.#log({ event: "dreaming.state.corrupt" });
        this.#state = emptyState();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await this.#cleanupStaleStaging().catch(() => undefined);
  }

  async #cleanupStaleStaging(): Promise<void> {
    const directory = join(this.#options.dataDir, "dreaming", "staging");
    const names = await readdir(directory).catch(() => [] as string[]);
    for (const name of names) {
      if (name.startsWith(".")) continue;
      await rm(join(directory, name), { recursive: true, force: true });
    }
  }

  #persist(): Promise<void> {
    const body = `${JSON.stringify(this.#state, null, 2)}\n`;
    const run = this.#writeChain.then(async () => {
      const directory = join(this.#options.memory.directory, STATE_DIR);
      const path = this.#statePath();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, body, { mode: 0o600 });
      await rename(temporary, path);
    });
    this.#writeChain = run.catch(() => undefined);
    return run;
  }

  #statePath(): string {
    return join(this.#options.memory.directory, STATE_DIR, STATE_FILE);
  }
}

function emptyState(): DreamingState {
  return {
    version: STATE_VERSION,
    lastNightlyDate: null,
    lastRun: null,
    lastAppliedSnapshot: null,
    failure: null,
    evidenceThrough: null,
    reminderTurns: 0,
  };
}

export function parseDreamingState(value: unknown): DreamingState {
  if (typeof value !== "object" || value === null) throw new Error("not an object");
  const record = value as Record<string, unknown>;
  if (record.version !== STATE_VERSION) throw new Error("unknown version");
  const lastNightlyDate = record.lastNightlyDate === undefined || record.lastNightlyDate === null
    ? null
    : localDateString(record.lastNightlyDate);
  const lastRun = record.lastRun === null ? null : parseRun(record.lastRun);
  const lastAppliedSnapshot = nullableString(record.lastAppliedSnapshot ?? record.lastAppliedCommit);
  const failure = record.failure === null
    ? null
    : (() => {
        if (typeof record.failure !== "object" || record.failure === null) throw new Error("bad failure");
        const item = record.failure as Record<string, unknown>;
        return { at: requiredString(item.at), reason: requiredString(item.reason) };
      })();
  const evidenceThrough = nullableEntryId(record.evidenceThrough);
  const reminderTurns = record.reminderTurns === undefined ? 0 : integer(record.reminderTurns);
  return { version: STATE_VERSION, lastNightlyDate, lastRun, lastAppliedSnapshot, failure, evidenceThrough, reminderTurns };
}

function parseRun(value: unknown): DreamingRunRecord {
  if (typeof value !== "object" || value === null) throw new Error("bad run");
  const record = value as Record<string, unknown>;
  const status = record.status;
  if (status !== "applied" && status !== "dry-run" && status !== "discarded" && status !== "failed" && status !== "no-change") {
    throw new Error("bad status");
  }
  return {
    startedAt: requiredString(record.startedAt),
    endedAt: requiredString(record.endedAt),
    status,
    snapshot: nullableString(record.snapshot ?? record.commit),
    reason: nullableString(record.reason),
  };
}

function localDateString(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) throw new Error("bad date");
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("bad integer");
  return value;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value === "") throw new Error("bad string");
  return value;
}

function nullableEntryId(value: unknown): EntryId | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("bad entry id");
  return value as EntryId;
}

function nullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error("bad string");
  return value;
}

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  let cached = FORMATTERS.get(timezone);
  if (cached === undefined) {
    cached = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    FORMATTERS.set(timezone, cached);
  }
  return cached;
}

type LocalParts = { readonly year: number; readonly month: number; readonly day: number; readonly hour: number; readonly minute: number };

function localParts(instantMs: number, timezone: string): LocalParts {
  const values: Record<string, number> = {};
  for (const part of formatter(timezone).formatToParts(new Date(instantMs))) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return {
    year: values.year ?? 1970,
    month: values.month ?? 1,
    day: values.day ?? 1,
    hour: values.hour ?? 0,
    minute: values.minute ?? 0,
  };
}

function localDate(instantMs: number, timezone: string): string {
  const parts = localParts(instantMs, timezone);
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function parseAt(at: string): [number, number] {
  if (!AT_SHAPE.test(at)) throw new Error(`invalid dreaming time: ${at}`);
  const [hour, minute] = at.split(":").map(Number);
  return [hour!, minute!];
}

function nextOccurrence(nowMs: number, timezone: string, at: string): number {
  const [hour, minute] = parseAt(at);
  let candidate = Math.floor(nowMs / 60_000) * 60_000 + 60_000;
  for (let step = 0; step <= 26 * 60; step += 1, candidate += 60_000) {
    const parts = localParts(candidate, timezone);
    if (parts.hour === hour && parts.minute === minute) return candidate;
  }
  throw new Error(`cannot schedule ${at} in ${timezone}`);
}

const FEEDBACK_EXCERPT_CHARS = 160;

function feedbackClip(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= FEEDBACK_EXCERPT_CHARS ? flat : `${flat.slice(0, FEEDBACK_EXCERPT_CHARS)}…`;
}

/**
 * Compact `<owner-feedback>` evidence lines — date, verdict, tags, the already
 * secret-redacted owner note and a short message excerpt; never credentials.
 */
export function formatOwnerFeedback(records: readonly EvalCaptureRecord[]): string {
  return records.map((record) => {
    const date = record.capturedAt.slice(0, 10);
    const tags = (record.tags ?? []).join(",");
    const head = `- ${date} ${record.verdict}${tags === "" ? "" : ` [${tags}]`}`;
    const parts = [head];
    const note = feedbackClip(record.note ?? "");
    if (note !== "") parts.push(`note: ${note}`);
    const excerpt = feedbackClip(record.userInput ?? record.assistantOutput ?? "");
    if (excerpt !== "") parts.push(`excerpt: ${excerpt}`);
    return parts.join(" ");
  }).join("\n");
}

function buildDreamPrompt(
  input: DreamingInput,
  timezone: string,
  roots?: { readonly from: string; readonly to: string },
  feedback: readonly EvalCaptureRecord[] = [],
): string {
  const rewrite = (value: string): string =>
    roots === undefined || roots.from === "" ? value : value.split(roots.from).join(roots.to);
  const ownerFeedback = feedback.length === 0
    ? ""
    : `
Owner thumbs-down/star feedback on recent replies (secrets already redacted):
<owner-feedback>
${formatOwnerFeedback(feedback)}
</owner-feedback>
`;
  return `Recent owner turns (oldest first, already bounded):
---
${input.transcript === "" ? "(none)" : rewrite(input.transcript)}
---

Activity since the last applied run (grouped by day; credential-shaped values are redacted):
---
${input.activity === "" ? "(none)" : rewrite(input.activity)}
---
${ownerFeedback}
Consolidate this into core memory now. Times are in ${timezone}. Finish every edit, then reply with one line.`;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code.slice(0, 64);
  return error instanceof Error && error.name === "AbortError" ? "ABORTED" : "DREAMING_FAILED";
}

function abortError(signal: AbortSignal): Error {
  const error = new Error("Dreaming turn was aborted");
  error.name = "AbortError";
  return Object.assign(error, { cause: signal.reason });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
