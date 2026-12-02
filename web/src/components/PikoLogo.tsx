import { cn } from "@/lib/utils";

export type PikoLogoMode = "idle" | "thinking" | "busy" | "approval";

const MODE_LABEL: Record<PikoLogoMode, string> = {
  idle: "在线待机",
  thinking: "思考回复中",
  busy: "子代理并行中",
  approval: "待确认审批",
};

/**
 * Piko 呼吸光环动态矢量 Logo（Pulse Core）：
 * - 外环：开口极细轨道环，随运行态平滑旋转或脉冲；
 * - 内核：暗黑高对比圆核 + 一对灵动白色胶囊双眸（待审批切琥珀色）；
 * - 完整支持四态：idle（呼吸眨眼）/ thinking（轨道匀速转 + 双眸扫视）/ busy（加速脉冲）/ approval（琥珀提示点头）。
 */
export function PikoLogo({
  mode = "idle",
  size = 22,
  className,
}: {
  mode?: PikoLogoMode;
  size?: number;
  className?: string;
}) {
  const isApproval = mode === "approval";

  return (
    <span
      data-piko-mode={mode}
      role="img"
      aria-label={`Piko ${MODE_LABEL[mode]}`}
      style={{ width: `${size}px`, height: `${size}px` }}
      className={cn("inline-flex shrink-0 items-center justify-center", className)}
    >
      <svg
        viewBox="0 0 32 32"
        className="size-full overflow-visible"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <circle
          className="piko-logo-orbit"
          cx="16"
          cy="16"
          r="13"
          stroke={isApproval ? "var(--attention)" : "currentColor"}
          strokeWidth="1.8"
          strokeDasharray="56 18"
          strokeLinecap="round"
        />
        <g className="piko-logo-body">
          <circle
            cx="16"
            cy="16"
            r="9.2"
            fill="#141418"
            stroke={isApproval ? "var(--attention)" : "#30303a"}
            strokeWidth="1"
          />
          <g className="piko-logo-eyes">
            <rect
              x="11.6"
              y="12.8"
              width="2.7"
              height="6.2"
              rx="1.35"
              fill={isApproval ? "var(--attention)" : "#ffffff"}
            />
            <rect
              x="17.7"
              y="12.8"
              width="2.7"
              height="6.2"
              rx="1.35"
              fill={isApproval ? "var(--attention)" : "#ffffff"}
            />
          </g>
        </g>
      </svg>
    </span>
  );
}
