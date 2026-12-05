import type { ToolExecutionResult } from "@earendil-works/pi-durable";

/**
 * The `ToolExecutionResult` envelope every builtin tool answers with: text output, optional audit
 * details, and on failure a stable code plus a matching error diagnostic. Single copies used to
 * live in each tool module.
 */

export type ToolDetails = Record<string, string | number | boolean | null>;

/** Text output plus audit details. */
export function toolText(text: string, details: ToolDetails): ToolExecutionResult {
  return { output: [{ type: "text", text }], details };
}

/**
 * Failure envelope. With a `tag` the output reads `tag (CODE): message`; without one it is the
 * bare `CODE: message` form the secret and browser tools use.
 */
export function toolFailure(tag: string | null, code: string, message: string): ToolExecutionResult {
  return {
    isError: true,
    output: [{ type: "text", text: tag === null ? `${code}: ${message}` : `${tag} (${code}): ${message}` }],
    details: { code },
    diagnostics: [{ severity: "error", code, message }],
  };
}

/** `.code` off an error-shaped value, with a stable fallback. */
export function errorCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" ? code : fallback;
}

/** Structured payload serialized for the model, clipped at 24 KB like the other text tools. */
export function toolJson(payload: unknown, details?: ToolDetails): ToolExecutionResult {
  const text = JSON.stringify(payload, null, 2);
  return {
    output: [{ type: "text", text: text.length > 24_000 ? `${text.slice(0, 24_000)}\n…[truncated]` : text }],
    ...(details === undefined || Object.keys(details).length === 0 ? {} : { details }),
  };
}

/** Run a tool body; a throw becomes the module's mapped failure result. */
export function toolAttempt(
  mapError: (error: unknown) => ToolExecutionResult,
  fn: () => Promise<ToolExecutionResult> | ToolExecutionResult,
): Promise<ToolExecutionResult> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.resolve(mapError(error));
  }
}
