import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Persistent trigger rules for the two-level inbox.
 *
 * The user configures rules in natural language through the main agent; this store keeps them in
 * SQLite so a restart cannot drop automation. `matchRules` is deliberately deterministic — exact
 * event-kind plus attribute equality — because the inbox's fast path must never depend on a model
 * call to decide whether a worker wakes up.
 */

export type TriggerDeliveryMode = "notify" | "summary" | "silent_if_empty";

export const TRIGGER_RULES_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS runtime_trigger_rules (
     rule_id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     enabled INTEGER NOT NULL DEFAULT 1,
     event_kind TEXT NOT NULL,
     source_filter_json TEXT NOT NULL DEFAULT '{}',
     objective_template TEXT NOT NULL,
     allowed_tools_json TEXT NOT NULL DEFAULT '[]',
     delivery_mode TEXT NOT NULL DEFAULT 'summary',
     require_approval_for_writes INTEGER NOT NULL DEFAULT 1,
     model_hint TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS runtime_trigger_rules_kind
     ON runtime_trigger_rules(event_kind, enabled)`,
];

export type TriggerRule = {
  readonly ruleId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly eventKind: string;
  /** Flat attribute equalities an event must satisfy for this rule to fire. */
  readonly sourceFilter: Readonly<Record<string, string>>;
  readonly objectiveTemplate: string;
  readonly allowedTools: readonly string[];
  readonly deliveryMode: TriggerDeliveryMode;
  readonly requireApprovalForWrites: boolean;
  readonly modelHint: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type CreateTriggerRuleInput = {
  readonly ruleId?: string;
  readonly name: string;
  readonly enabled?: boolean;
  readonly eventKind: string;
  readonly sourceFilter?: Readonly<Record<string, string>>;
  readonly objectiveTemplate: string;
  readonly allowedTools?: readonly string[];
  readonly deliveryMode?: TriggerDeliveryMode;
  readonly requireApprovalForWrites?: boolean;
  readonly modelHint?: string;
};

export type UpdateTriggerRuleInput = Partial<Omit<CreateTriggerRuleInput, "ruleId">>;

/** A normalized inbox event; `attributes` carries the flat fields the filter matches against. */
export type TriggerEvent = {
  readonly kind: string;
  readonly source?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
};

export type TriggerRuleFailure =
  | "TRIGGER_RULE_INVALID"
  | "TRIGGER_RULE_NOT_FOUND"
  | "TRIGGER_RULE_EXISTS"
  | "TRIGGER_RULE_STORE";

export class TriggerRuleError extends Error {
  constructor(readonly code: TriggerRuleFailure, message: string) {
    super(message);
    this.name = "TriggerRuleError";
  }
}

const DELIVERY_MODES: readonly TriggerDeliveryMode[] = ["notify", "summary", "silent_if_empty"];
const MAX_TEXT_CHARS = 2_000;
const MAX_FILTER_KEYS = 32;
const MAX_TOOLS = 64;

type RuleDbRow = {
  rule_id: string;
  name: string;
  enabled: number;
  event_kind: string;
  source_filter_json: string;
  objective_template: string;
  allowed_tools_json: string;
  delivery_mode: string;
  require_approval_for_writes: number;
  model_hint: string | null;
  created_at: string;
  updated_at: string;
};

function requireText(value: string | undefined, field: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0) {
    throw new TriggerRuleError("TRIGGER_RULE_INVALID", `${field} must not be empty`);
  }
  if (trimmed.length > MAX_TEXT_CHARS) {
    throw new TriggerRuleError("TRIGGER_RULE_INVALID", `${field} is too long`);
  }
  return trimmed;
}

function parseFilter(json: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    // Null-prototype record: a stored "__proto__" key must stay an ordinary own property instead
    // of silently mutating the map's prototype.
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function parseTools(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function ruleRow(record: RuleDbRow): TriggerRule {
  const deliveryMode = (DELIVERY_MODES as readonly string[]).includes(record.delivery_mode)
    ? record.delivery_mode as TriggerDeliveryMode
    : "summary";
  return Object.freeze({
    ruleId: record.rule_id,
    name: record.name,
    enabled: record.enabled === 1,
    eventKind: record.event_kind,
    sourceFilter: Object.freeze(parseFilter(record.source_filter_json)),
    objectiveTemplate: record.objective_template,
    allowedTools: Object.freeze(parseTools(record.allowed_tools_json)),
    deliveryMode,
    requireApprovalForWrites: record.require_approval_for_writes === 1,
    modelHint: record.model_hint,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  });
}

function validateFilter(filter: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(filter ?? {})) {
    if (Object.keys(out).length >= MAX_FILTER_KEYS) {
      throw new TriggerRuleError("TRIGGER_RULE_INVALID", "sourceFilter has too many keys");
    }
    if (key.trim().length === 0 || key.length > 120) {
      throw new TriggerRuleError("TRIGGER_RULE_INVALID", "sourceFilter key is invalid");
    }
    out[key] = clip(String(value ?? ""));
  }
  return out;
}

function validateTools(tools: readonly string[] | undefined): string[] {
  const list = (tools ?? []).map((tool) => requireText(tool, "allowedTools[]"));
  if (list.length > MAX_TOOLS) {
    throw new TriggerRuleError("TRIGGER_RULE_INVALID", "allowedTools has too many entries");
  }
  return [...new Set(list)];
}

function clip(value: string): string {
  return value.length <= MAX_TEXT_CHARS ? value : value.slice(0, MAX_TEXT_CHARS);
}

function validateDeliveryMode(mode: TriggerDeliveryMode | undefined): TriggerDeliveryMode {
  if (mode === undefined) return "summary";
  if (!(DELIVERY_MODES as readonly string[]).includes(mode)) {
    throw new TriggerRuleError("TRIGGER_RULE_INVALID", "deliveryMode is not a known mode");
  }
  return mode;
}

export class SqliteTriggerRuleStore {
  readonly #db: DatabaseSync;
  readonly #stmts = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  /** kind → enabled rules, in `listRules` order. Rebuilt lazily; cleared on every write. */
  #enabledByKind: Map<string, TriggerRule[]> | null = null;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#db.exec("PRAGMA foreign_keys = ON");
    for (const statement of TRIGGER_RULES_SCHEMA_SQL) this.#db.exec(statement);
  }

  #stmt(sql: string): ReturnType<DatabaseSync["prepare"]> {
    let stmt = this.#stmts.get(sql);
    if (stmt === undefined) {
      stmt = this.#db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
  }

  close(): void {
    this.#db.close();
  }

  createRule(input: CreateTriggerRuleInput, now = new Date().toISOString()): TriggerRule {
    const ruleId = input.ruleId ?? `tr_${randomBytes(8).toString("hex")}`;
    const rule = {
      ruleId,
      name: requireText(input.name, "name"),
      enabled: input.enabled ?? true,
      eventKind: requireText(input.eventKind, "eventKind"),
      sourceFilter: validateFilter(input.sourceFilter),
      objectiveTemplate: requireText(input.objectiveTemplate, "objectiveTemplate"),
      allowedTools: validateTools(input.allowedTools),
      deliveryMode: validateDeliveryMode(input.deliveryMode),
      requireApprovalForWrites: input.requireApprovalForWrites ?? true,
      modelHint: input.modelHint === undefined ? null : clip(input.modelHint.trim()),
    };
    try {
      this.#stmt(`INSERT INTO runtime_trigger_rules
        (rule_id, name, enabled, event_kind, source_filter_json, objective_template,
         allowed_tools_json, delivery_mode, require_approval_for_writes, model_hint, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        rule.ruleId,
        rule.name,
        rule.enabled ? 1 : 0,
        rule.eventKind,
        JSON.stringify(rule.sourceFilter),
        rule.objectiveTemplate,
        JSON.stringify(rule.allowedTools),
        rule.deliveryMode,
        rule.requireApprovalForWrites ? 1 : 0,
        rule.modelHint === null || rule.modelHint.length === 0 ? null : rule.modelHint,
        now,
        now,
      );
    } catch (error) {
      const message = (error as Error).message;
      if (/UNIQUE|PRIMARY KEY/i.test(message)) {
        throw new TriggerRuleError("TRIGGER_RULE_EXISTS", `rule ${ruleId} already exists`);
      }
      throw new TriggerRuleError("TRIGGER_RULE_STORE", message);
    }
    this.#enabledByKind = null;
    const created = this.getRule(ruleId);
    if (created === undefined) throw new TriggerRuleError("TRIGGER_RULE_STORE", "rule vanished after insert");
    return created;
  }

  getRule(ruleId: string): TriggerRule | undefined {
    const row = this.#stmt("SELECT * FROM runtime_trigger_rules WHERE rule_id = ?").get(ruleId) as RuleDbRow | undefined;
    return row === undefined ? undefined : ruleRow(row);
  }

  listRules(options: { enabledOnly?: boolean } = {}): readonly TriggerRule[] {
    const sql = options.enabledOnly === true
      ? "SELECT * FROM runtime_trigger_rules WHERE enabled = 1 ORDER BY created_at, rule_id"
      : "SELECT * FROM runtime_trigger_rules ORDER BY created_at, rule_id";
    return (this.#stmt(sql).all() as RuleDbRow[]).map(ruleRow);
  }

  updateRule(ruleId: string, patch: UpdateTriggerRuleInput, now = new Date().toISOString()): TriggerRule {
    const existing = this.getRule(ruleId);
    if (existing === undefined) {
      throw new TriggerRuleError("TRIGGER_RULE_NOT_FOUND", `rule ${ruleId} does not exist`);
    }
    const merged = {
      name: patch.name === undefined ? existing.name : requireText(patch.name, "name"),
      enabled: patch.enabled ?? existing.enabled,
      eventKind: patch.eventKind === undefined ? existing.eventKind : requireText(patch.eventKind, "eventKind"),
      sourceFilter: patch.sourceFilter === undefined ? { ...existing.sourceFilter } : validateFilter(patch.sourceFilter),
      objectiveTemplate: patch.objectiveTemplate === undefined
        ? existing.objectiveTemplate
        : requireText(patch.objectiveTemplate, "objectiveTemplate"),
      allowedTools: patch.allowedTools === undefined ? [...existing.allowedTools] : validateTools(patch.allowedTools),
      deliveryMode: patch.deliveryMode === undefined ? existing.deliveryMode : validateDeliveryMode(patch.deliveryMode),
      requireApprovalForWrites: patch.requireApprovalForWrites ?? existing.requireApprovalForWrites,
      modelHint: patch.modelHint === undefined ? existing.modelHint : clip(patch.modelHint.trim()) || null,
    };
    this.#stmt(`UPDATE runtime_trigger_rules SET
      name = ?, enabled = ?, event_kind = ?, source_filter_json = ?, objective_template = ?,
      allowed_tools_json = ?, delivery_mode = ?, require_approval_for_writes = ?, model_hint = ?,
      updated_at = ?
      WHERE rule_id = ?`).run(
      merged.name,
      merged.enabled ? 1 : 0,
      merged.eventKind,
      JSON.stringify(merged.sourceFilter),
      merged.objectiveTemplate,
      JSON.stringify(merged.allowedTools),
      merged.deliveryMode,
      merged.requireApprovalForWrites ? 1 : 0,
      merged.modelHint,
      now,
      ruleId,
    );
    this.#enabledByKind = null;
    const updated = this.getRule(ruleId);
    if (updated === undefined) throw new TriggerRuleError("TRIGGER_RULE_STORE", "rule vanished after update");
    return updated;
  }

  setEnabled(ruleId: string, enabled: boolean, now = new Date().toISOString()): TriggerRule {
    return this.updateRule(ruleId, { enabled }, now);
  }

  deleteRule(ruleId: string): boolean {
    const changes = this.#stmt("DELETE FROM runtime_trigger_rules WHERE rule_id = ?").run(ruleId);
    this.#enabledByKind = null;
    return Number(changes.changes) > 0;
  }

  /**
   * Deterministic matcher for the inbox fast path: a rule fires when it is enabled, its event kind
   * equals the event's, and every `sourceFilter` entry equals the event's attribute of the same
   * key (`source` also resolves the top-level `event.source`).
   */
  matchRules(event: TriggerEvent): readonly TriggerRule[] {
    if (typeof event.kind !== "string" || event.kind.length === 0) return [];
    const candidates = this.#enabledIndex().get(event.kind);
    if (candidates === undefined || candidates.length === 0) return [];
    const attributes = event.attributes ?? {};
    const valueOf = (key: string): unknown =>
      key === "source" && event.source !== undefined ? event.source : attributes[key];
    return candidates.filter((rule) =>
      Object.entries(rule.sourceFilter).every(([key, expected]) => String(valueOf(key) ?? "") === expected),
    );
  }

  /** Enabled rules bucketed by event kind, same order as `listRules`; rebuilt after any write. */
  #enabledIndex(): ReadonlyMap<string, readonly TriggerRule[]> {
    if (this.#enabledByKind === null) {
      const index = new Map<string, TriggerRule[]>();
      for (const rule of this.listRules({ enabledOnly: true })) {
        const bucket = index.get(rule.eventKind);
        if (bucket === undefined) index.set(rule.eventKind, [rule]);
        else bucket.push(rule);
      }
      this.#enabledByKind = index;
    }
    return this.#enabledByKind;
  }
}
