import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  McpRefreshLockBusyError,
  type McpOAuthServerStore,
  type McpOAuthState,
} from "@earendil-works/pi-mcp/oauth";

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 60_000;
const LOCK_POLL_MIN_MS = 25;
const LOCK_POLL_MAX_MS = 200;

export type FileOAuthStateStoreOptions = {
  readonly lockTimeoutMs?: number;
  readonly staleLockMs?: number;
};

export class FileOAuthStateStore implements McpOAuthServerStore {
  #writes: Promise<void> = Promise.resolve();
  #localLock: Promise<void> = Promise.resolve();
  readonly #lockTimeoutMs: number;
  readonly #staleLockMs: number;

  constructor(
    readonly path: string,
    options: FileOAuthStateStoreOptions = {},
  ) {
    this.#lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.#staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  }

  async load(): Promise<McpOAuthState | undefined> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return JSON.parse(text) as McpOAuthState;
  }

  save(state: McpOAuthState): Promise<void> {
    const write = this.#writes.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
      await rename(temporary, this.path);
    });
    this.#writes = write.catch(() => {});
    return write;
  }

  async withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.#localLock;
    let releaseLocal!: () => void;
    this.#localLock = new Promise<void>((resolve) => {
      releaseLocal = resolve;
    });
    try {
      await previous;
      const releaseFile = await this.#acquireFileLock();
      try {
        return await fn();
      } finally {
        await releaseFile();
      }
    } finally {
      releaseLocal();
    }
  }

  async #acquireFileLock(): Promise<() => Promise<void>> {
    const lockPath = `${this.path}.lock`;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + this.#lockTimeoutMs;
    let pollMs = LOCK_POLL_MIN_MS;

    for (;;) {
      try {
        const handle = await open(lockPath, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
        } finally {
          await handle.close();
        }
        return async () => {
          await unlink(lockPath).catch(() => {});
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const info = await stat(lockPath);
          if (Date.now() - info.mtimeMs >= this.#staleLockMs) {
            await unlink(lockPath).catch(() => {});
            continue;
          }
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
        }
        if (Date.now() >= deadline) {
          throw new McpRefreshLockBusyError();
        }
        await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
        pollMs = Math.min(LOCK_POLL_MAX_MS, pollMs * 2);
      }
    }
  }
}
