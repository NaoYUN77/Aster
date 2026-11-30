import { registerPlugin } from "@capacitor/core";
import { isCapacitor } from "./platform";

export type PairConnectResult = {
  localUrl: string;
  localPort: number;
};

export type EasyTierStatus = {
  running: boolean;
  available?: boolean;
  localUrl?: string | null;
};

type AsterEasyTierPlugin = {
  startFromPairLink(options: { link: string }): Promise<PairConnectResult>;
  stop(): Promise<{ stopped: boolean }>;
  getStatus(): Promise<EasyTierStatus>;
};

const AsterEasyTier = registerPlugin<AsterEasyTierPlugin>("AsterEasyTier");

/** Start the Android EasyTier --no-tun client and return the loopback origin. */
export async function connectAndroidPairLink(link: string): Promise<PairConnectResult> {
  if (!isCapacitor()) {
    throw new Error("配对链接需要在 Android 客户端中使用");
  }
  return AsterEasyTier.startFromPairLink({ link });
}

export async function readAndroidEasyTierStatus(): Promise<EasyTierStatus | null> {
  if (!isCapacitor()) return null;
  try {
    return await AsterEasyTier.getStatus();
  } catch {
    return null;
  }
}
