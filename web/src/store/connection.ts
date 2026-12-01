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

function pairUnsupportedMessage(): string {
  return "配对链接需要在桌面或 Android 客户端中使用";
}

async function connectNativePairLink(link: string): Promise<{ localUrl: string; localPort: number }> {
  const plat = platform();
  if (plat === "tauri") return connectPairLink(link);
  if (plat === "capacitor") return connectAndroidPairLink(link);
  throw new Error(pairUnsupportedMessage());
}

async function startPairingTunnel(input: string): Promise<SaveServerResult> {
  const parsed = parsePairLink(input);
  if (!parsed.ok) return parsed;
  if (platform() !== "tauri" && platform() !== "capacitor") {
    return { ok: false, message: pairUnsupportedMessage() };
  }
  try {
    const result = await connectNativePairLink(parsed.link);
    await storageSet(SERVER_URL_KEY, result.localUrl);
    await storageSet(PAIR_LINK_KEY, parsed.link);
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
        const restored = await startPairingTunnel(storedLink);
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
    let target = raw;
    if (looksLikePairLink(raw)) {
      const started = await startPairingTunnel(raw);
      if (!started.ok) return { ok: false, message: started.message };
      target = started.url;
      set({ baseUrl: started.url, needsServer: false });
    } else if (input !== undefined) {
      target = normalizeServerUrl(input);
    }

    const validation = validateServerUrl(target);
    if (!validation.ok) return { ok: false, message: validation.message };

    const startedAt = performance.now();
    try {
      const health = await checkHealth(validation.url);
      return {
        ok: true,
        version: health.version,
        latencyMs: Math.round(performance.now() - startedAt),
      };
    } catch (error) {
      return { ok: false, message: toApiError(error).message };
    }
  },
}));
