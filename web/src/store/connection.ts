import { create } from "zustand";
import { checkHealth, configureApi } from "@/api/client";
import { toApiError } from "@/api/errors";
import { connectAndroidPairLink } from "@/lib/android-net";
import { connectPairLink } from "@/lib/desktop-net";
import { looksLikePairLink, parsePairLink } from "@/lib/pair-link";
import { platform } from "@/lib/platform";
import {
  defaultWebBaseUrl,
  normalizeServerUrl,
  validateServerUrl,
} from "@/lib/server-url";
import { storageGet, storageRemove, storageSet } from "@/lib/storage";

export type ConnectionTestResult =
  | { ok: true; version: string; latencyMs: number }
  | { ok: false; message: string };

export type SaveServerResult =
  | { ok: true; url: string }
  | { ok: false; message: string };

type ConnectionState = {
  ready: boolean;
  baseUrl: string;
  needsServer: boolean;
  bootstrap: () => Promise<void>;
  saveServerUrl: (input: string) => Promise<SaveServerResult>;
  testConnection: (input?: string) => Promise<ConnectionTestResult>;
};

const SERVER_URL_KEY = "serverUrl";
const PAIR_LINK_KEY = "pairLink";
const TUNNEL_RETRY_BUDGET_MS = 8_000;
const TUNNEL_RETRY_INTERVAL_MS = 300;
const TUNNEL_FIRST_ATTEMPT_TIMEOUT_MS = 600;
const TUNNEL_ATTEMPT_TIMEOUT_MS = 2_000;

function isLoopbackIpv4(url: string): boolean {
  try {
    return new URL(url).hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function isRetryableTunnelError(error: unknown): boolean {
  const apiError = toApiError(error);
  return apiError.status === 0 || apiError.status >= 500;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function checkHealthWithColdStartRetry(
  url: string,
  allowColdStartRetry: boolean,
): Promise<{ version: string; latencyMs: number }> {
  if (!allowColdStartRetry) {
    const startedAt = performance.now();
    const health = await checkHealth(url);
    return {
      version: health.version,
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }

  const deadline = Date.now() + TUNNEL_RETRY_BUDGET_MS;
  let attempt = 0;
  while (true) {
    attempt += 1;
    const remainingMs = deadline - Date.now();
    // First probe is deliberately short (600ms): a cold EasyTier tunnel that is
    // still coming up must fail fast so we retry quickly instead of blocking
    // 2.5s. Later attempts get more headroom within the same 8s budget.
    const capMs = attempt === 1 ? TUNNEL_FIRST_ATTEMPT_TIMEOUT_MS : TUNNEL_ATTEMPT_TIMEOUT_MS;
    const attemptTimeoutMs = Math.max(
      TUNNEL_RETRY_INTERVAL_MS,
      Math.min(capMs, remainingMs),
    );
    const startedAt = performance.now();
    try {
      const health = await checkHealth(url, attemptTimeoutMs);
      return {
        version: health.version,
        latencyMs: Math.round(performance.now() - startedAt),
      };
    } catch (error) {
      const timeLeftMs = deadline - Date.now();
      if (!isRetryableTunnelError(error) || timeLeftMs <= 0) {
        throw error;
      }
      await sleep(Math.min(TUNNEL_RETRY_INTERVAL_MS, timeLeftMs));
    }
  }
}

function pairUnsupportedMessage(): string {
  return "配对链接需要在桌面或 Android 客户端中使用";
}

async function connectNativePairLink(link: string): Promise<{ localUrl: string; localPort: number }> {
  const plat = platform();
  if (plat === "tauri") return connectPairLink(link);
  if (plat === "capacitor") return connectAndroidPairLink(link);
  throw new Error(pairUnsupportedMessage());
}

async function startPairingTunnel(
  input: string,
  opts?: { linkAlreadyStored?: boolean },
): Promise<SaveServerResult> {
  const parsed = parsePairLink(input);
  if (!parsed.ok) return parsed;
  if (platform() !== "tauri" && platform() !== "capacitor") {
    return { ok: false, message: pairUnsupportedMessage() };
  }
  try {
    const result = await connectNativePairLink(parsed.link);
    await Promise.all([
      storageSet(SERVER_URL_KEY, result.localUrl),
      // Bootstrap restores the stored link verbatim — writing the same value
      // back serially wastes cold-start time for zero effect.
      opts?.linkAlreadyStored === true ? Promise.resolve() : storageSet(PAIR_LINK_KEY, parsed.link),
    ]);
    configureApi({ baseUrl: result.localUrl });
    return { ok: true, url: result.localUrl };
  } catch (error) {
    return { ok: false, message: toApiError(error).message };
  }
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  ready: false,
  baseUrl: "",
  needsServer: false,

  bootstrap: async () => {
    if (platform() === "web") {
      const baseUrl = defaultWebBaseUrl();
      configureApi({ baseUrl });
      set({ ready: true, baseUrl, needsServer: false });
      return;
    }

    // Android: restore the EasyTier tunnel from the saved pairing link so the
    // API client points at http://127.0.0.1:<port>. Desktop does this in the
    // Rust shell during setup() and we only have to read the stored origin.
    if (platform() === "capacitor") {
      const storedLink = await storageGet(PAIR_LINK_KEY);
      if (storedLink && looksLikePairLink(storedLink)) {
        // Native connect() is idempotent on the same link: a tunnel the app
        // warm-up already started is reused instead of torn down and rebuilt.
        const restored = await startPairingTunnel(storedLink, { linkAlreadyStored: true });
        if (restored.ok) {
          set({ ready: true, baseUrl: restored.url, needsServer: false });
          return;
        }
      }
    }

    const stored = await storageGet(SERVER_URL_KEY);
    if (stored) {
      const validation = validateServerUrl(stored);
      if (validation.ok) {
        configureApi({ baseUrl: validation.url });
        set({ ready: true, baseUrl: validation.url, needsServer: false });
        return;
      }
    }

    configureApi({ baseUrl: "" });
    set({ ready: true, baseUrl: "", needsServer: true });
  },

  saveServerUrl: async (input) => {
    if (looksLikePairLink(input)) {
      const result = await startPairingTunnel(input);
      if (result.ok) {
        set({ baseUrl: result.url, needsServer: false });
      }
      return result;
    }

    const validation = validateServerUrl(input);
    if (!validation.ok) return { ok: false, message: validation.message };
    await storageSet(SERVER_URL_KEY, validation.url);
    await storageRemove(PAIR_LINK_KEY);
    configureApi({ baseUrl: validation.url });
    set({ baseUrl: validation.url, needsServer: false });
    return { ok: true, url: validation.url };
  },

  testConnection: async (input) => {
    const raw = input === undefined ? get().baseUrl : input;
    const isPairInput = looksLikePairLink(raw);
    let target = raw;
    if (isPairInput) {
      const started = await startPairingTunnel(raw);
      if (!started.ok) return { ok: false, message: started.message };
      target = started.url;
      set({ baseUrl: started.url, needsServer: false });
    } else if (input !== undefined) {
      target = normalizeServerUrl(input);
    }

    const validation = validateServerUrl(target);
    if (!validation.ok) return { ok: false, message: validation.message };

    try {
      const result = await checkHealthWithColdStartRetry(
        validation.url,
        isPairInput || isLoopbackIpv4(validation.url),
      );
      return {
        ok: true,
        version: result.version,
        latencyMs: result.latencyMs,
      };
    } catch (error) {
      return { ok: false, message: toApiError(error).message };
    }
  },
}));
