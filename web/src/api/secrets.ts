import { apiRequest } from "./browser";

/* ------------------------------------------------------------------ */
/* 与 src/secrets/types.ts 同构的锁定契约                                */
/* ------------------------------------------------------------------ */

export type SecretUsageScope = "browser" | "http" | "both";

export type SecretFieldSpec = {
  readonly key: string;
  readonly label: string;
  readonly secret: boolean;
  readonly placeholder?: string;
  readonly required?: boolean;
};

export type SecretInjectionRequestView = {
  readonly id: string;
  readonly purpose: string;
  readonly targetDomains: readonly string[];
  readonly usage: SecretUsageScope;
  readonly fields: readonly SecretFieldSpec[];
  readonly requestedBy: string;
  readonly createdAt: string;
  readonly expiresAt: number;
  readonly allowPersist: boolean;
};

export type SavedSecretMetadata = {
  readonly id: string;
  readonly purpose: string;
  readonly targetDomains: readonly string[];
  readonly usage: SecretUsageScope;
  readonly fieldKeys: readonly string[];
  readonly persisted: boolean;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
};

export type SecretInjectionSubmitInput = {
  readonly values: Record<string, string>;
  readonly persist?: boolean;
};

export type SecretInjectionCancelReason = "denied" | "cancelled" | "timeout";

export type SecretInjectionCancelInput = {
  readonly reason?: SecretInjectionCancelReason;
};

/* ------------------------------------------------------------------ */
/* REST（写接口由 apiRequest 自动携带 X-Aster-Client: web）                */
/* ------------------------------------------------------------------ */

export function listPendingSecretInjections(): Promise<{
  pending: SecretInjectionRequestView[];
}> {
  return apiRequest<{ pending: SecretInjectionRequestView[] }>(
    "/api/v1/secret-injections/pending",
  );
}

/** 响应绝不回显明文，只返回不透明句柄元数据。 */
export function submitSecretInjection(
  requestId: string,
  input: SecretInjectionSubmitInput,
): Promise<{ ok: true; secret: SavedSecretMetadata }> {
  return apiRequest<{ ok: true; secret: SavedSecretMetadata }>(
    `/api/v1/secret-injections/${encodeURIComponent(requestId)}/submit`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function cancelSecretInjection(
  requestId: string,
  input: SecretInjectionCancelInput = {},
): Promise<{ ok: true }> {
  return apiRequest<{ ok: true }>(
    `/api/v1/secret-injections/${encodeURIComponent(requestId)}/cancel`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function listSavedSecrets(): Promise<{ secrets: SavedSecretMetadata[] }> {
  return apiRequest<{ secrets: SavedSecretMetadata[] }>("/api/v1/secrets");
}

export function revokeSecret(secretId: string): Promise<{ ok: true; id: string }> {
  return apiRequest<{ ok: true; id: string }>(
    `/api/v1/secrets/${encodeURIComponent(secretId)}`,
    { method: "DELETE" },
  );
}
