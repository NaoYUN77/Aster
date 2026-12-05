import { randomBytes } from "node:crypto";
import { ConnectorError } from "./errors.js";

export type CredentialBinding = {
  readonly connectionId: string;
  readonly tool: string;
  readonly requestId: string;
  readonly ownerId: string;
};

type Lease = CredentialBinding & {
  readonly capability: string;
  readonly token: string;
  readonly expiresAt: number;
};

export class CredentialBroker {
  readonly #leases = new Map<string, Lease>();

  issue(binding: CredentialBinding, token: string, ttlMs: number): string {
    const capability = randomBytes(32).toString("base64url");
    this.#leases.set(capability, {
      ...binding,
      capability,
      token,
      expiresAt: Date.now() + Math.max(1_000, ttlMs),
    });
    return capability;
  }

  consume(capability: string, binding: CredentialBinding): string {
    const lease = this.#leases.get(capability);
    if (lease === undefined || lease.expiresAt <= Date.now()
      || lease.connectionId !== binding.connectionId
      || lease.tool !== binding.tool
      || lease.requestId !== binding.requestId
      || lease.ownerId !== binding.ownerId) {
      throw new ConnectorError("CONNECTOR_CREDENTIAL_UNREADABLE", "credential lease is invalid or expired");
    }
    this.#leases.delete(capability);
    return lease.token;
  }

  revokeAll(): void {
    this.#leases.clear();
  }

  get size(): number {
    for (const [key, lease] of this.#leases) {
      if (lease.expiresAt <= Date.now()) this.#leases.delete(key);
    }
    return this.#leases.size;
  }
}
