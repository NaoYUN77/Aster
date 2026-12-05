import type { ToolExecutionResult } from "@earendil-works/pi-durable";

export type ToolDetails = Record<string, string | number | boolean | null>;

export function toolText(text: string, details: ToolDetails): ToolExecutionResult {
  return { output: [{ type: "text", text }], details };
}

export function toolFailure(tag: string | null, code: string, message: string): ToolExecutionResult {
  return {
    isError: true,
    output: [{ type: "text", text: tag === null ? `${code}: ${message}` : `${tag} (${code}): ${message}` }],
    details: { code },
    diagnostics: [{ severity: "error", code, message }],
  };
}

export function errorCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" ? code : fallback;
}

export function toolJson(payload: unknown, details?: ToolDetails): ToolExecutionResult {
  const text = JSON.stringify(payload, null, 2);
  return {
    output: [{ type: "text", text: text.length > 24_000 ? `${text.slice(0, 24_000)}\n…[truncated]` : text }],
    ...(details === undefined || Object.keys(details).length === 0 ? {} : { details }),
  };
}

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
