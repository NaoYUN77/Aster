import { getApiConfig, notifyUnauthorized } from "./client";
import { ApiError, errorBodyOf, statusError, toApiError } from "./errors";

export type ReplyStylePreset = "crisp" | "minimal" | "neutral" | "detailed";

export type ReplyStylePresetInfo = {
  id: ReplyStylePreset;
  label: string;
  summary: string;
};

export type ReplyStyleResponse = {
  preset: ReplyStylePreset;
  customInstructions: string;
  updatedAt: string | null;
  presets: ReplyStylePresetInfo[];
};

export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 600;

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

export async function getReplyStyle(): Promise<ReplyStyleResponse> {
  return requestJson<ReplyStyleResponse>("/api/v1/settings/style", { method: "GET" });
}

export async function updateReplyStyle(input: {
  preset: ReplyStylePreset;
  customInstructions: string;
}): Promise<ReplyStyleResponse> {
  return requestJson<ReplyStyleResponse>("/api/v1/settings/style", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}
