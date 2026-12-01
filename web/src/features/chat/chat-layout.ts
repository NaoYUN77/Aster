import { cn } from "@/lib/utils";

export const RAIL_WIDTH_PX = 64;
export const COLUMN_MAX_PX = 960;
export const INSPECTOR_WIDTH_1440_PX = 432;
export const INSPECTOR_WIDTH_2000_PX = 520;

export type ChatColumnVariant = "thread" | "banner" | "composer";

/** 面板关闭时 960 居中列；打开后吃掉侧栏与 Inspector 之间的剩余宽度。 */
export function chatColumnClass(
  inspectorOpen: boolean,
  variant: ChatColumnVariant,
): string {
  const width = inspectorOpen
    ? "mx-auto w-full px-4 md:px-6"
    : "mx-auto w-full px-4 md:px-6 max-w-[960px]";

  if (variant === "banner") {
    return cn(
      width,
      "flex items-center justify-between gap-2 py-1.5 text-[11.5px]",
    );
  }
  if (variant === "composer") {
    return cn(width, "relative pb-2.5 pt-1 md:pb-4");
  }
  return cn(width, "py-4 md:py-5");
}

export function inspectorWidthClass(): string {
  return "w-[432px] min-[2000px]:w-[520px]";
}

/**
 * 关闭态任务胶囊的 aria-label。有数字时必须是这个句式。
 * 无待关注且无活跃项时退化为「任务与面板」。
 */
export function taskPillAriaLabel(alertCount: number, activeCount: number): string {
  if (alertCount <= 0 && activeCount <= 0) return "任务与面板";
  const alerts = Math.max(0, alertCount);
  const active = Math.max(0, activeCount);
  return `任务与面板（${alerts} 项需关注，${active} 个活跃项）`;
}

export const COMPOSER_PLACEHOLDER = "给 Aster 发消息，或输入 $ 呼出命令 ...";
export const NOTIFICATION_BANNER_COPY = "开启系统提醒，不错过后台审批或定时通知";
export const INSPECTOR_FOOTER_COPY = "新建或修改任务？直接告诉 Aster 即可";
