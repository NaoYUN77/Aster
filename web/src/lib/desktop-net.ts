import { isTauri } from "./platform";

export type PairConnectResult = {
  localUrl: string;
  localPort: number;
};

export type EasyTierStatus = {
  running: boolean;
  localUrl?: string | null;
};

/** Start the desktop EasyTier --no-tun client and return the loopback origin. */
export async function connectPairLink(link: string): Promise<PairConnectResult> {
  if (!isTauri()) {
    throw new Error("配对链接需要在桌面客户端中使用");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PairConnectResult>("connect_pair_link", { link });
}

export async function readEasyTierStatus(): Promise<EasyTierStatus | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<EasyTierStatus>("easytier_status");
}
