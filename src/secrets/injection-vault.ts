// Blind secret injection vault: plaintext lives only inside this module (and in
// the opt-in AES-256-GCM store on disk). Everything the agent sees is an opaque
// {{secret:<id>:<field>}} handle resolved at the outbound edge, after a strict
// per-secret domain allowlist + usage-scope check. Public APIs never return
// plaintext; outbound-adjacent text passes through scrubSecrets().

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDomainAllowed } from "../browser/security.js";
import type {
  SavedSecretMetadata,
  SecretFieldSpec,
  SecretInjectionCancelInput,
  SecretInjectionRequestView,
  SecretInjectionSubmitInput,
  SecretUsageScope,
} from "./types.js";

export class SecretVaultError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SecretVaultError";
    this.code = code;
  }
}

export type SecretVaultErrorCode =
  | "SECRET_NOT_FOUND"
  | "SECRET_DOMAIN_MISMATCH"
  | "SECRET_USAGE_MISMATCH"
  | "SECRET_REQUEST_NOT_FOUND"
  | "SECRET_REQUEST_EXPIRED"
  | "SECRET_INVALID_INPUT";

export type SecretInjectionOutcome =
  | {
    status: "submitted";
    secretId: string;
    handles: Record<string, string>;
    /** Submitted secret's metadata (no plaintext) — lets callers reuse field keys/id directly. */
    secret: SavedSecretMetadata;
  }
  | { status: "denied" | "cancelled" | "timeout" };

type SecretRecord = {
  id: string;
  purpose: string;
  targetDomains: string[];
  usage: SecretUsageScope;
  fields: Record<string, string>;
  persisted: boolean;
  createdAt: number;
  lastUsedAt: number | null;
};

type PendingRequest = {
  view: SecretInjectionRequestView;
  resolve: (outcome: SecretInjectionOutcome) => void;
  timer: NodeJS.Timeout;
};

// Matches the tool-side SECRET_HANDLE_ANY shape exactly — any handle-shaped
// token is validated (unknown ids throw SECRET_NOT_FOUND) rather than passing
// through unresolved.
const HANDLE_PATTERN = /\{\{secret:([A-Za-z0-9_-]+):([A-Za-z0-9_.-]+)\}\}/g;
const REDACTED = "[REDACTED_SECRET]";
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const VAULT_DIR = "secrets";
const VAULT_FILE = "vault.enc.json";
const KEY_FILE = "vault.key";

function newSecretId(): string {
  return `sec_${randomBytes(8).toString("base64url")}`;
}

function newRequestId(): string {
  return `req_${randomBytes(8).toString("base64url")}`;
}

export class SecretInjectionVault {
  private readonly dataDir: string | null;
  private readonly requestTimeoutMs: number;
  private readonly now: () => number;

  private readonly secrets = new Map<string, SecretRecord>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly waitActiveListeners = new Set<(waiting: boolean) => void>();
  private waitActive = false;

  private encryptionKey: Buffer | null = null;
  private vaultLoaded = false;

  constructor(opts: { dataDir?: string | null; requestTimeoutMs?: number; now?: () => number } = {}) {
    this.dataDir = opts.dataDir ?? null;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.now = opts.now ?? (() => Date.now());
    this.loadPersistedVault();
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Opens a pending injection request. The returned outcome promise settles on
   * submit/cancel/TTL expiry; while any request is pending the wait-active hook
   * reports true so the caller can pause sub-agent timeout accounting.
   */
  createInjectionRequest(input: {
    purpose: string;
    targetDomains: string[];
    usage: SecretUsageScope;
    fields: SecretFieldSpec[];
    requestedBy: string;
    timeoutMs?: number;
    allowPersist?: boolean;
  }): { request: SecretInjectionRequestView; outcome: Promise<SecretInjectionOutcome> } {
    const now = this.now();
    const timeoutMs = input.timeoutMs ?? this.requestTimeoutMs;
    const view: SecretInjectionRequestView = {
      id: newRequestId(),
      purpose: input.purpose,
      targetDomains: [...input.targetDomains],
      usage: input.usage,
      fields: [...input.fields],
      requestedBy: input.requestedBy,
      createdAt: new Date(now).toISOString(),
      expiresAt: now + timeoutMs,
      allowPersist: input.allowPersist ?? true,
    };
    let resolveOutcome: (outcome: SecretInjectionOutcome) => void = () => {};
    const outcome = new Promise<SecretInjectionOutcome>((resolve) => {
      resolveOutcome = resolve;
    });
    const timer = setTimeout(() => this.expireRequest(view.id), timeoutMs);
    timer.unref?.();
    this.pending.set(view.id, { view, resolve: resolveOutcome, timer });
    this.refreshWaitActive();
    return { request: view, outcome };
  }

  /**
   * Validates the submitted values, stores the secret (ephemeral by default;
   * AES-256-GCM persisted only when both the request allows it and the user
   * opted in), settles the outcome with opaque handles and returns metadata.
   */
  submit(requestId: string, input: SecretInjectionSubmitInput): SavedSecretMetadata {
    const pending = this.pending.get(requestId);
    if (pending === undefined) {
      throw new SecretVaultError("SECRET_REQUEST_NOT_FOUND", `No pending injection request ${requestId}.`);
    }
    if (this.now() > pending.view.expiresAt) {
      this.settleRequest(requestId, { status: "timeout" });
      throw new SecretVaultError("SECRET_REQUEST_EXPIRED", `Injection request ${requestId} already expired.`);
    }
    if (typeof input !== "object" || input === null || typeof input.values !== "object" || input.values === null) {
      throw new SecretVaultError("SECRET_INVALID_INPUT", "Submission must carry a values object.");
    }
    const fields: Record<string, string> = {};
    for (const spec of pending.view.fields) {
      const value = input.values[spec.key];
      if (value === undefined || value === "") {
        if (spec.required === true) {
          throw new SecretVaultError("SECRET_INVALID_INPUT", `Field ${JSON.stringify(spec.key)} is required.`);
        }
        continue;
      }
      if (typeof value !== "string") {
        throw new SecretVaultError("SECRET_INVALID_INPUT", `Field ${JSON.stringify(spec.key)} must be a string.`);
      }
      fields[spec.key] = value;
    }
    const persisted = input.persist === true && pending.view.allowPersist;
    const record: SecretRecord = {
      id: newSecretId(),
      purpose: pending.view.purpose,
      targetDomains: [...pending.view.targetDomains],
      usage: pending.view.usage,
      fields,
      persisted,
      createdAt: this.now(),
      lastUsedAt: null,
    };
    this.secrets.set(record.id, record);
    if (persisted) this.persistVault();
    const metadata = this.toMetadata(record);
    const handles: Record<string, string> = {};
    for (const key of Object.keys(fields)) handles[key] = handleFor(record.id, key);
    this.settleRequest(requestId, { status: "submitted", secretId: record.id, handles, secret: metadata });
    return metadata;
  }

  cancel(requestId: string, input?: SecretInjectionCancelInput): void {
    if (!this.pending.has(requestId)) {
      throw new SecretVaultError("SECRET_REQUEST_NOT_FOUND", `No pending injection request ${requestId}.`);
    }
    this.settleRequest(requestId, { status: input?.reason ?? "cancelled" });
  }

  pendingRequests(): SecretInjectionRequestView[] {
    return [...this.pending.values()].map((entry) => entry.view);
  }

  /** Fires when pendingCount crosses 0→1 (true) or 1→0 (false). */
  subscribeWaitActive(listener: (waiting: boolean) => void): () => void {
    this.waitActiveListeners.add(listener);
    return () => this.waitActiveListeners.delete(listener);
  }

  /**
   * Replaces {{secret:<id>:<field>}} handles in text with plaintext, after
   * checking every touched secret against the target host (dot-boundary domain
   * match on targetDomains) and the usage scope. Any failure throws a coded
   * SecretVaultError and nothing is resolved.
   */
  resolveHandlesInText(
    text: string,
    ctx: { targetHost: string; usage: "browser" | "http" },
  ): { resolved: string; containsSecret: boolean; matchedSecretValues: string[] } {
    const matched = new Set<string>();
    let usageDirty = false;
    const resolved = text.replace(HANDLE_PATTERN, (_whole, secretId: string, fieldKey: string) => {
      const record = this.secrets.get(secretId);
      if (record === undefined) {
        throw new SecretVaultError("SECRET_NOT_FOUND", `Unknown secret handle ${secretId}.`);
      }
      if (!isDomainAllowed(ctx.targetHost, record.targetDomains)) {
        throw new SecretVaultError(
          "SECRET_DOMAIN_MISMATCH",
          `Secret ${secretId} is not allowed on host ${JSON.stringify(ctx.targetHost)}.`,
        );
      }
      if (record.usage !== "both" && record.usage !== ctx.usage) {
        throw new SecretVaultError(
          "SECRET_USAGE_MISMATCH",
          `Secret ${secretId} is scoped to ${record.usage} usage, not ${ctx.usage}.`,
        );
      }
      const value = record.fields[fieldKey];
      if (value === undefined) {
        throw new SecretVaultError("SECRET_NOT_FOUND", `Secret ${secretId} has no field ${JSON.stringify(fieldKey)}.`);
      }
      matched.add(value);
      record.lastUsedAt = this.now();
      if (record.persisted) usageDirty = true;
      return value;
    });
    if (usageDirty) this.persistVault();
    return { resolved, containsSecret: matched.size > 0, matchedSecretValues: [...matched] };
  }

  /**
   * Removes every known plaintext (plus extraValues) from text — the raw value
   * and its URL-encoded/base64/base64url forms. Values shorter than 6 chars
   * are skipped entirely: their encodings are too collision-prone and the raw
   * token would mangle ordinary words.
   */
  scrubSecrets(text: string, extraValues?: string[]): string {
    const values = new Set<string>();
    for (const record of this.secrets.values()) {
      for (const value of Object.values(record.fields)) {
        if (value !== "") values.add(value);
      }
    }
    for (const value of extraValues ?? []) {
      if (value !== "") values.add(value);
    }
    let out = text;
    for (const value of values) {
      if (value.length < 6) continue;
      out = out.split(value).join(REDACTED);
      for (const encoded of encodedForms(value)) {
        if (encoded !== value) out = out.split(encoded).join(REDACTED);
      }
    }
    return out;
  }

  /** Metadata only — purpose, domains, field names; never a value. */
  listMetadata(filter?: { domain?: string; usage?: SecretUsageScope }): SavedSecretMetadata[] {
    const out: SavedSecretMetadata[] = [];
    for (const record of this.secrets.values()) {
      if (filter?.domain !== undefined && !isDomainAllowed(filter.domain, record.targetDomains)) continue;
      if (filter?.usage !== undefined && record.usage !== "both" && record.usage !== filter.usage) continue;
      out.push(this.toMetadata(record));
    }
    return out;
  }

  getHandle(secretId: string, fieldKey: string): string {
    const record = this.secrets.get(secretId);
    if (record === undefined || !(fieldKey in record.fields)) {
      throw new SecretVaultError("SECRET_NOT_FOUND", `No secret ${secretId} field ${JSON.stringify(fieldKey)}.`);
    }
    return handleFor(secretId, fieldKey);
  }

  hasSecret(secretId: string): boolean {
    return this.secrets.has(secretId);
  }

  /** Removes the secret from memory and, when persisted, rewrites the vault file. */
  revoke(secretId: string): boolean {
    const record = this.secrets.get(secretId);
    if (record === undefined) return false;
    this.secrets.delete(secretId);
    if (record.persisted) this.persistVault();
    return true;
  }

  /** Drops every non-persisted secret (task end / abort cleanup). */
  purgeEphemeral(): void {
    for (const [id, record] of this.secrets) {
      if (!record.persisted) this.secrets.delete(id);
    }
  }

  /** Settles outstanding requests as cancelled and stops their timers. */
  shutdown(): void {
    for (const id of [...this.pending.keys()]) {
      this.settleRequest(id, { status: "cancelled" });
    }
  }

  // ---- internals ----

  private expireRequest(requestId: string): void {
    if (!this.pending.has(requestId)) return;
    this.settleRequest(requestId, { status: "timeout" });
  }

  private settleRequest(requestId: string, outcome: SecretInjectionOutcome): void {
    const pending = this.pending.get(requestId);
    if (pending === undefined) return;
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    this.refreshWaitActive();
    pending.resolve(outcome);
  }

  private refreshWaitActive(): void {
    const waiting = this.pending.size > 0;
    if (waiting === this.waitActive) return;
    this.waitActive = waiting;
    for (const listener of this.waitActiveListeners) {
      try {
        listener(waiting);
      } catch {
        // A throwing listener never breaks vault state transitions.
      }
    }
  }

  private toMetadata(record: SecretRecord): SavedSecretMetadata {
    return {
      id: record.id,
      purpose: record.purpose,
      targetDomains: [...record.targetDomains],
      usage: record.usage,
      fieldKeys: Object.keys(record.fields),
      persisted: record.persisted,
      createdAt: new Date(record.createdAt).toISOString(),
      lastUsedAt: record.lastUsedAt === null ? null : new Date(record.lastUsedAt).toISOString(),
    };
  }

  // ---- opt-in encrypted persistence ----

  private get secretsDir(): string | null {
    return this.dataDir === null ? null : join(this.dataDir, VAULT_DIR);
  }

  private key(): Buffer | null {
    if (this.encryptionKey !== null) return this.encryptionKey;
    const dir = this.secretsDir;
    if (dir === null) return null;
    const keyPath = join(dir, KEY_FILE);
    if (existsSync(keyPath)) {
      const key = readFileSync(keyPath);
      if (key.length !== 32) throw new SecretVaultError("SECRET_INVALID_INPUT", "vault.key is not 32 bytes.");
      this.encryptionKey = key;
      return key;
    }
    mkdirSync(dir, { recursive: true });
    const key = randomBytes(32);
    writeFileSync(keyPath, key, { mode: 0o600 });
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      // Windows has no POSIX mode bits; the ACL stays the platform default.
    }
    this.encryptionKey = key;
    return key;
  }

  private persistVault(): void {
    const dir = this.secretsDir;
    if (dir === null) return;
    const key = this.key();
    if (key === null) return;
    mkdirSync(dir, { recursive: true });
    const records = [...this.secrets.values()]
      .filter((record) => record.persisted)
      .map((record) => ({
        id: record.id,
        purpose: record.purpose,
        targetDomains: record.targetDomains,
        usage: record.usage,
        fields: record.fields,
        persisted: true,
        createdAt: new Date(record.createdAt).toISOString(),
        lastUsedAt: record.lastUsedAt === null ? null : new Date(record.lastUsedAt).toISOString(),
      }));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ v: 1, secrets: records }), "utf8"), cipher.final()]);
    const envelope = JSON.stringify({
      v: 1,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: ciphertext.toString("base64"),
    });
    atomicWrite(join(dir, VAULT_FILE), envelope);
  }

  private loadPersistedVault(): void {
    if (this.vaultLoaded) return;
    this.vaultLoaded = true;
    const dir = this.secretsDir;
    if (dir === null) return;
    const vaultPath = join(dir, VAULT_FILE);
    const keyPath = join(dir, KEY_FILE);
    if (!existsSync(vaultPath) || !existsSync(keyPath)) return;
    try {
      const key = readFileSync(keyPath);
      if (key.length !== 32) throw new Error("vault.key is not 32 bytes");
      this.encryptionKey = key;
      const envelope = JSON.parse(readFileSync(vaultPath, "utf8")) as {
        iv?: string;
        tag?: string;
        data?: string;
      };
      if (typeof envelope.iv !== "string" || typeof envelope.tag !== "string" || typeof envelope.data !== "string") {
        throw new Error("vault envelope is missing fields");
      }
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]);
      const doc = JSON.parse(plaintext.toString("utf8")) as { secrets?: PersistedSecret[] };
      for (const entry of doc.secrets ?? []) {
        const record = revivePersisted(entry);
        if (record !== null) this.secrets.set(record.id, record);
      }
    } catch (error) {
      this.encryptionKey = null;
      console.warn("secret injection vault could not be loaded; starting empty:", error);
    }
  }
}

type PersistedSecret = {
  id?: unknown;
  purpose?: unknown;
  targetDomains?: unknown;
  usage?: unknown;
  fields?: unknown;
  createdAt?: unknown;
  lastUsedAt?: unknown;
};

function revivePersisted(entry: PersistedSecret): SecretRecord | null {
  if (typeof entry.id !== "string" || !entry.id.startsWith("sec_")) return null;
  if (typeof entry.purpose !== "string") return null;
  const usage = entry.usage;
  if (usage !== "browser" && usage !== "http" && usage !== "both") return null;
  const targetDomains = Array.isArray(entry.targetDomains)
    ? entry.targetDomains.filter((domain): domain is string => typeof domain === "string")
    : null;
  if (targetDomains === null) return null;
  const fields: Record<string, string> = {};
  if (typeof entry.fields === "object" && entry.fields !== null) {
    for (const [key, value] of Object.entries(entry.fields)) {
      if (typeof value === "string") fields[key] = value;
    }
  }
  const createdAt = typeof entry.createdAt === "string" ? Date.parse(entry.createdAt) : Number.NaN;
  const lastUsedAt = typeof entry.lastUsedAt === "string" ? Date.parse(entry.lastUsedAt) : null;
  return {
    id: entry.id,
    purpose: entry.purpose,
    targetDomains,
    usage,
    fields,
    persisted: true,
    createdAt: Number.isNaN(createdAt) ? Date.now() : createdAt,
    lastUsedAt: lastUsedAt !== null && !Number.isNaN(lastUsedAt) ? lastUsedAt : null,
  };
}

function handleFor(secretId: string, fieldKey: string): string {
  return `{{secret:${secretId}:${fieldKey}}}`;
}

function encodedForms(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  const base64 = bytes.toString("base64");
  const base64url = bytes.toString("base64url");
  const forms = [encodeURIComponent(value), base64];
  if (base64url !== base64) forms.push(base64url);
  return forms;
}

/** tmp-file + rename write so a crash never leaves a half-written vault. */
function atomicWrite(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows has no POSIX mode bits.
  }
}
