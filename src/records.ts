/**
 * Tiny structural predicates shared across the codebase. They used to live as private copies in
 * ~25 files; they are pure and dependency-free, so they stay in one leaf module.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** True when the string contains a surrogate code unit with no partner. */
export function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}

/** Bounds text by Unicode characters without splitting a surrogate pair. */
export function clip(value: string, max: number): string {
  const characters = [...value];
  return characters.length <= max ? value : `${characters.slice(0, max).join("")}…`;
}

/** Copy the named fields that are present (not `undefined`) into a fresh options object. */
export function defined<T, K extends keyof T>(input: T, ...keys: readonly K[]): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {};
  for (const key of keys) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  return out;
}

/** `value` trimmed non-empty within `max` chars, or `fail` supplies the thrown error. */
export function requireText(
  value: string | undefined,
  field: string,
  max: number,
  fail: (message: string) => Error,
): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0) throw fail(`${field} must not be empty`);
  if (trimmed.length > max) throw fail(`${field} is too long`);
  return trimmed;
}
