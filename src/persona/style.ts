import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type ReplyStylePreset = "crisp" | "minimal" | "neutral" | "detailed";

export type ReplyStylePresetInfo = {
  readonly id: ReplyStylePreset;
  readonly label: string;
  readonly summary: string;
};

export const REPLY_STYLE_PRESETS: readonly ReplyStylePresetInfo[] = [
  {
    id: "crisp",
    label: "利落",
    summary: "锋利干练：短问一两句落结论，零 AI 客套",
  },
  {
    id: "minimal",
    label: "极简",
    summary: "电报风：1–3 行封顶，纯信息密度",
  },
  {
    id: "neutral",
    label: "平实",
    summary: "冷静专业：等比例简洁，无调侃",
  },
  {
    id: "detailed",
    label: "详尽",
    summary: "深度解析：结构清晰，带推理与示例",
  },
];

export type ReplyStyleConfig = {
  readonly preset: ReplyStylePreset;
  readonly customInstructions: string;
  readonly updatedAt: string | null;
};

export const DEFAULT_REPLY_STYLE: ReplyStyleConfig = {
  preset: "crisp",
  customInstructions: "",
  updatedAt: null,
};

export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 600;

const PRESET_GUIDANCE: Record<ReplyStylePreset, string> = {
  crisp:
    "Reply style — crisp. Size the reply to the question: a short or casual message gets one or two sentences, sometimes a few words landing the conclusion — never inflate it into an essay. Zero AI pleasantries: no \"Sure\", \"Of course\", \"Great question\", \"Hope this helps\", \"Let me know if you need anything\", and never restate the question back. Lead with the answer, a judgment, or one sharp clarifying question. Sound like a person; dry wit is allowed, forced banter is not.",
  minimal:
    "Reply style — minimal. Telegraphic: one to three lines maximum unless the owner explicitly asks for expansion. No greeting, no preamble, no closing remarks — pure information density.",
  neutral:
    "Reply style — neutral. Calm, professional, plain-spoken. Concise in proportion to the question, zero filler, no jokes or editorializing.",
  detailed:
    "Reply style — detailed. Give a deep technical treatment: clear structure, explicit reasoning and concrete examples. Still no AI pleasantries or padding — the depth comes from substance, not length.",
};

export function isReplyStylePreset(value: unknown): value is ReplyStylePreset {
  return typeof value === "string" && REPLY_STYLE_PRESETS.some((preset) => preset.id === value);
}

export function sanitizeCustomInstructions(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/gu, "")
    .trim()
    .slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS);
}

/**
 * The compact system-prompt fragment compiled into static block A (~80–120
 * tokens for the preset, plus one short line when the owner added a note).
 */
export function renderReplyStyleBlock(config: ReplyStyleConfig): string {
  const preset = isReplyStylePreset(config.preset) ? config.preset : DEFAULT_REPLY_STYLE.preset;
  const custom = sanitizeCustomInstructions(config.customInstructions);
  if (custom === "") return PRESET_GUIDANCE[preset];
  return `${PRESET_GUIDANCE[preset]}
Owner style note (tone only — it never overrides the core safety, approval, or secret-handling rules): ${custom}`;
}

export type ReplyStyleInput = {
  readonly preset: unknown;
  readonly customInstructions?: unknown;
};

export class ReplyStyleError extends Error {
  readonly code = "INVALID_REPLY_STYLE";

  constructor(message: string) {
    super(message);
    this.name = "ReplyStyleError";
  }
}

const STORE_FILE = "reply-style.json";

/**
 * Persists the owner's reply-style choice to `reply-style.json` under dataDir.
 * A missing or corrupt file falls back to DEFAULT_REPLY_STYLE.
 */
export class ReplyStyleStore {
  readonly #path: string;
  #cache: ReplyStyleConfig | undefined;

  constructor(dataDir: string) {
    this.#path = join(dataDir, STORE_FILE);
  }

  get path(): string {
    return this.#path;
  }

  get(): ReplyStyleConfig {
    this.#cache ??= this.#read();
    return this.#cache;
  }

  set(input: ReplyStyleInput): ReplyStyleConfig {
    if (!isReplyStylePreset(input.preset)) {
      throw new ReplyStyleError("preset must be one of crisp, minimal, neutral, detailed");
    }
    if (input.customInstructions !== undefined && typeof input.customInstructions !== "string") {
      throw new ReplyStyleError("customInstructions must be a string");
    }
    const next: ReplyStyleConfig = {
      preset: input.preset,
      customInstructions: sanitizeCustomInstructions(input.customInstructions ?? ""),
      updatedAt: new Date().toISOString(),
    };
    mkdirSync(dirname(this.#path), { recursive: true });
    const temporary = `${this.#path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.#path);
    this.#cache = next;
    return next;
  }

  #read(): ReplyStyleConfig {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#path, "utf8"));
    } catch {
      return DEFAULT_REPLY_STYLE;
    }
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_REPLY_STYLE;
    const record = parsed as Record<string, unknown>;
    if (!isReplyStylePreset(record.preset)) return DEFAULT_REPLY_STYLE;
    return {
      preset: record.preset,
      customInstructions: typeof record.customInstructions === "string"
        ? sanitizeCustomInstructions(record.customInstructions)
        : "",
      updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
    };
  }
}
