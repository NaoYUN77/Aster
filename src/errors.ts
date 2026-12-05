export class ConfigurationError extends Error {
  override name = "ConfigurationError";
}

export class StateError extends Error {
  override name = "StateError";
}

export class SkillError extends Error {
  constructor(readonly code: "SKILL_NOT_FOUND" | "SKILL_TOO_LARGE" | "SKILL_UNREADABLE", message: string) {
    super(message);
    this.name = "SkillError";
  }
}

export class ReminderError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ReminderError";
  }
}

export function errorCode(error: unknown): string {
  if (error instanceof Error && "code" in error && typeof error.code === "string"
    && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)) return error.code;
  if (error instanceof Error && error.name === "TimeoutError") return "TIMEOUT";
  return "EXECUTION_ERROR";
}
