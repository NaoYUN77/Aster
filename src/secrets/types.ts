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

export type SecretInjectionCancelInput = {
  readonly reason?: "denied" | "cancelled" | "timeout";
};
