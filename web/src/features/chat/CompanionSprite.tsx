import { PikoLogo, type PikoLogoMode } from "@/components/PikoLogo";

export type CompanionMode = "idle" | "working" | "busy" | "approval";

export function deriveCompanionMode(
  activeStatus: "queued" | "running" | null,
  queueLength: number,
  activeSubagents = 0,
  pendingApprovals = 0,
): CompanionMode {
  if (pendingApprovals > 0) return "approval";
  if ((activeStatus === "running" || activeSubagents > 0) && queueLength > 0) {
    return "busy";
  }
  if (activeSubagents > 1) return "busy";
  if (activeStatus === "running" || activeStatus === "queued" || activeSubagents > 0) {
    return "working";
  }
  return "idle";
}

function toLogoMode(mode: CompanionMode): PikoLogoMode {
  if (mode === "working") return "thinking";
  return mode;
}

/**
 * 顶部悬浮胶囊中的 Piko 动态矢量形象（呼吸光环 Pulse Core）。
 */
export function CompanionSprite({
  mode,
  size = 22,
}: {
  mode: CompanionMode;
  size?: number;
}) {
  return <PikoLogo mode={toLogoMode(mode)} size={size} className="text-foreground" />;
}
