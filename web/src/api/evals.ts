import { getApiConfig, notifyUnauthorized } from "./client";
import { ApiError, errorBodyOf, statusError, toApiError } from "./errors";

export type EvalVerdict = "bad" | "good";

export type EvalFeedbackTag =
  | "forgot_memory"
  | "wrong_tool"
  | "too_verbose"
  | "too_eager"
  | "looping"
  | "hallucinated"
  | "missed_approval"
  | "lost_after_compaction"
  | "slow_or_expensive"
  | "great_answer"
  | "other";

export type EvalCaptureRecord = {
  id: string;
  verdict: EvalVerdict;
  tags?: EvalFeedbackTag[];
  note?: string;
  messageId?: string;
  conversationId?: string;
  model?: string;
  userInput?: string;
  assistantOutput?: string;
  capturedAt: string;
};

export type EvalCaptureInput = {
  verdict: EvalVerdict;
  tags?: EvalFeedbackTag[];
  note?: string;
  messageId?: string;
  userInput?: string;
  assistantOutput?: string;
};

/** Bad Case 标记面板与 Android 端保持同一组简短中文标签。 */
export const BAD_CASE_TAGS: ReadonlyArray<{ id: EvalFeedbackTag; label: string }> = [
  { id: "forgot_memory", label: "忘事" },
  { id: "too_verbose", label: "太啰嗦" },
  { id: "too_eager", label: "没确认就做" },
  { id: "wrong_tool", label: "乱调工具" },
  { id: "lost_after_compaction", label: "压缩失忆" },
  { id: "hallucinated", label: "幻觉" },
  { id: "looping", label: "死循环" },
  { id: "other", label: "其他" },
];

const TAG_LABELS: Record<EvalFeedbackTag, string> = {
  forgot_memory: "忘事",
  too_verbose: "太啰嗦",
  too_eager: "没确认就做",
  wrong_tool: "乱调工具",
  lost_after_compaction: "压缩失忆",
  hallucinated: "幻觉",
  looping: "死循环",
  missed_approval: "漏审批",
  slow_or_expensive: "慢/贵",
  great_answer: "好回答",
  other: "其他",
};

export function evalTagLabel(tag: string): string {
  return TAG_LABELS[tag as EvalFeedbackTag] ?? tag;
}

/** 「Bad Case X · Golden Y」一行摘要。 */
export function summarizeCaptures(items: readonly EvalCaptureRecord[]): {
  bad: number;
  good: number;
  text: string;
} {
  const bad = items.filter((item) => item.verdict === "bad").length;
  const good = items.filter((item) => item.verdict === "good").length;
  return { bad, good, text: `Bad Case ${bad} · Golden ${good}` };
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { baseUrl } = getApiConfig();
  const url = `${baseUrl.replace(/\/+$/, "")}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        "X-Aster-Client": "web",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch (error) {
    throw toApiError(error);
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (response.ok) return body as T;
  if (response.status === 401) notifyUnauthorized();
  const errBody = errorBodyOf(body);
  if (errBody) throw new ApiError(errBody.code, errBody.message, response.status);
  throw statusError(response.status);
}

export async function listEvalCaptures(
  params: { verdict?: EvalVerdict; tag?: string } = {},
): Promise<{ items: EvalCaptureRecord[] }> {
  const query = new URLSearchParams();
  if (params.verdict) query.set("verdict", params.verdict);
  if (params.tag) query.set("tag", params.tag);
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  return requestJson<{ items: EvalCaptureRecord[] }>(`/api/v1/evals/captures${suffix}`, {
    method: "GET",
  });
}

export async function createEvalCapture(
  input: EvalCaptureInput,
): Promise<{ capture: EvalCaptureRecord }> {
  return requestJson<{ capture: EvalCaptureRecord }>("/api/v1/evals/captures", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function deleteEvalCapture(id: string): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(
    `/api/v1/evals/captures/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}
