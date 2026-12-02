import { cn } from "@/lib/utils";

export const RAIL_WIDTH_PX = 60;
export const COLUMN_MAX_PX = 780;
export const INSPECTOR_PIN_MIN_VIEWPORT_PX = 1024;
export const CHAT_MIN_STAGE_WIDTH_PX = 500;
export const INSPECTOR_DEFAULT_WIDTH_PX = 340;
export const INSPECTOR_MIN_WIDTH_PX = 260;
export const INSPECTOR_MAX_WIDTH_PX = 560;
export const INSPECTOR_MAX_VIEWPORT_RATIO = 0.36;
export const INSPECTOR_WIDTH_STORAGE_KEY = "piko.inspectorWidth";

export type ChatColumnVariant = "thread" | "banner" | "composer";

/** 对话区保持 Grok 式 780px 舒适阅读列居中，兼顾宽屏可读性与缩放/窄屏适配。 */
export function chatColumnClass(
  _inspectorOpen: boolean,
  variant: ChatColumnVariant,
  options?: { hasTopBanner?: boolean },
): string {
  const width = "mx-auto w-full max-w-[780px] px-3 sm:px-5 lg:px-6";

  if (variant === "banner") {
    return cn(
      width,
      "flex items-center justify-between gap-2 py-1.5 text-[11.5px]",
    );
  }
  if (variant === "composer") {
    return cn(width, "relative pb-2.5 pt-1.5 md:pb-4");
  }
  return cn(
    width,
    options?.hasTopBanner
      ? "pt-3 pb-6 md:pt-4 md:pb-8"
      : "pt-14 pb-6 md:pt-16 md:pb-8",
  );
}

export function clampInspectorWidth(width: number): number {
  if (!Number.isFinite(width)) return INSPECTOR_DEFAULT_WIDTH_PX;
  return Math.max(
    INSPECTOR_MIN_WIDTH_PX,
    Math.min(INSPECTOR_MAX_WIDTH_PX, Math.round(width)),
  );
}

/**
 * 结合当前视口宽度动态约束右侧常驻边栏最大宽度，防止浏览器缩放或窄窗时
 * 挤压对话主区域或导致水平溢出。
 */
export function resolveInspectorMaxWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return INSPECTOR_MAX_WIDTH_PX;
  }
  const maxByChat = Math.floor(
    viewportWidth - RAIL_WIDTH_PX - CHAT_MIN_STAGE_WIDTH_PX,
  );
  const maxByRatio = Math.floor(viewportWidth * INSPECTOR_MAX_VIEWPORT_RATIO);
  return Math.max(
    INSPECTOR_MIN_WIDTH_PX,
    Math.min(INSPECTOR_MAX_WIDTH_PX, maxByChat, maxByRatio),
  );
}

export function resolveInspectorWidth(
  preferredWidth: number,
  viewportWidth?: number,
): number {
  const base = clampInspectorWidth(preferredWidth);
  if (viewportWidth === undefined) return base;
  const maxForViewport = resolveInspectorMaxWidth(viewportWidth);
  return Math.max(INSPECTOR_MIN_WIDTH_PX, Math.min(base, maxForViewport));
}

/** 移动端工作台胶囊的 aria-label。 */
export function taskPillAriaLabel(
  alertCount: number,
  activeCount: number,
  subagentCount = 0,
): string {
  const alerts = Math.max(0, alertCount);
  const active = Math.max(0, activeCount);
  const subs = Math.max(0, subagentCount);
  if (alerts <= 0 && active <= 0 && subs <= 0) return "工作台面板";
  const parts: string[] = [];
  if (subs > 0) parts.push(`${subs} 个子代理运行中`);
  if (alerts > 0) parts.push(`${alerts} 项需关注`);
  if (active > 0) parts.push(`${active} 个活跃任务`);
  return `工作台面板（${parts.join("，")}）`;
}

export const COMPOSER_PLACEHOLDER = "给 Piko 发消息，或输入 $ 呼出命令…";
export const NOTIFICATION_BANNER_COPY = "开启系统提醒，不错过后台审批或定时通知";
export const INSPECTOR_FOOTER_COPY = "拖拽左侧边缘可调宽";
