import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ConfigurationError } from "../errors.js";
import { isRecord } from "../records.js";

const SECRETS_VERSION = 1;

export function maskApiKey(key: string): string {
  return key.length <= 8 ? "***" : `${key.slice(0, 3)}...${key.slice(-4)}`;
}

type SecretFile = {
  version: number;
  secrets: Record<string, { apiKey: string }>;
};

export class SecretsStore {
  #writes: Promise<void> = Promise.resolve();
  readonly path: string;
  #secrets: Map<string, string>;

  constructor(dataDir: string) {
    this.path = join(dataDir, "model-secrets.json");
    this.#secrets = this.#load();
  }

  #load(): Map<string, string> {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch {
      throw new ConfigurationError(`Stored API keys could not be read: ${this.path} is not valid JSON`);
    }
    if (!isRecord(raw) || raw.version !== SECRETS_VERSION || !isRecord(raw.secrets)) {
      throw new ConfigurationError(`Stored API keys could not be read: ${this.path} has an unexpected layout`);
    }
    const secrets = new Map<string, string>();
    for (const [id, entry] of Object.entries(raw.secrets)) {
      if (isRecord(entry) && typeof entry.apiKey === "string" && entry.apiKey !== "") {
        secrets.set(id, entry.apiKey);
      }
    }
    return secrets;
  }

  get(id: string): string | undefined {
    return this.#secrets.get(id);
  }

  ids(): string[] {
    return [...this.#secrets.keys()];
  }

  set(id: string, apiKey: string): Promise<void> {
    this.#secrets.set(id, apiKey);
    return this.#save();
  }

  delete(id: string): Promise<void> {
    if (!this.#secrets.delete(id)) return Promise.resolve();
    return this.#save();
  }

  #save(): Promise<void> {
    const file: SecretFile = {
      version: SECRETS_VERSION,
      secrets: Object.fromEntries([...this.#secrets.entries()].map(([id, apiKey]) => [id, { apiKey }])),
    };
    const write = this.#writes.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temporary, JSON.stringify(file), { mode: 0o600 });
      await rename(temporary, this.path);
    });
    this.#writes = write.catch(() => {});
    return write;
  }
}
