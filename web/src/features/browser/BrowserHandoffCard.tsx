import { useState, type FormEvent } from "react";
import { Lock } from "lucide-react";
import { toast } from "sonner";
import {
  resolveBrowserHandoff,
  type BrowserHandoffView,
} from "@/api/browser";
import { userFacingMessage } from "@/api/errors";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useBrowserStore, useBrowserStreamViewer } from "@/store/browser";
import { BrowserViewport } from "./BrowserViewport";

type ResolveAction = "submit_code" | "continue" | "abort";

function HandoffLiveCanvas({ snapshotDataUrl }: { snapshotDataUrl: string | null }) {
  // 缩小版验证卡按 800px 宽度订阅自适应 30fps 交互流，支持直接拖拽滑块/扫码。
  useBrowserStreamViewer(800);

  return (
    <div className="relative aspect-[16/10] max-h-[420px] w-full overflow-hidden bg-stage">
      <BrowserViewport
        variant="embedded"
        fallbackImageUrl={snapshotDataUrl}
        className="h-full w-full"
      />
    </div>
  );
}

/**
 * 主对话框内嵌缩小版真实远程浏览器验证卡（严格对齐 piko-browser-chat-handoff.html，AC-14）：
 * - 去掉静态假二维码图标占位，直接复用 BrowserViewport 呈现可拖拽滑块 / 实时扫码的缩小版真页面；
 * - 极简顶部浏览器状态条（锁 + URL + LIVE 尺寸 + 已暂停计时）；
 * - 仅当 kind === "verification_code"（或提供 codeHint）时按需展示紧凑验证码输入框；
 * - 底部单行操作栏：我已完成验证，继续执行 / 全屏接管 ↗ / 中止任务。
 */
export function BrowserHandoffCard({
  className,
  handoff: handoffProp,
  onOpen,
}: {
  className?: string;
  handoff?: BrowserHandoffView | null;
  onOpen?: () => void;
}) {
  const storeHandoff = useBrowserStore((state) => state.pendingHandoff);
  const status = useBrowserStore((state) => state.status);
  const resolveHandoff = useBrowserStore((state) => state.resolveHandoff);
  const setWindowOpen = useBrowserStore((state) => state.setWindowOpen);

  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<ResolveAction | null>(null);

  const handoff = handoffProp !== undefined ? handoffProp : storeHandoff;
  if (!handoff) return null;

  const needsCode =
    handoff.kind === "verification_code" || handoff.codeHint !== undefined;

  const resolve = async (action: ResolveAction) => {
    if (busy) return;
    const trimmed = code.trim();
    if (action === "submit_code" && trimmed === "") {
      toast.info("请先输入验证码");
      return;
    }
    setBusy(action);
    try {
      await resolveBrowserHandoff(
        handoff.id,
        action === "submit_code"
          ? { action: "submit_code", code: trimmed }
          : action === "continue"
            ? { action: "continue" }
            : { action: "abort", reason: "user_aborted" },
      );
      resolveHandoff(handoff.id);
      setCode("");
      if (action === "abort") {
        toast.info("已中止浏览器任务");
      } else {
        toast.success("已恢复浏览器子代理执行");
      }
    } catch (error) {
      toast.error(userFacingMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void resolve("submit_code");
  };

  const hintText =
    handoff.kind === "qr_scan"
      ? "请扫码完成验证"
      : handoff.kind === "verification_code"
        ? "请输入验证码"
        : handoff.kind === "captcha_interactive"
          ? "直接拖拽或点击完成验证"
          : "请在画面中完成登录";

  const continueLabel =
    handoff.kind === "qr_scan"
      ? "我已扫码，继续执行"
      : "我已完成验证，继续执行";

  const viewportW = status?.viewport.width || 1280;
  const viewportH = status?.viewport.height || 800;
  const isHttps = handoff.url.startsWith("https://");

  return (
    <section
      aria-label="实时浏览器验证接管卡片"
      data-browser-handoff-card="true"
      className={cn(
        "flex w-full flex-col overflow-hidden rounded-xl border border-attention-border bg-composer",
        className,
      )}
    >
      {/* Card Top Mini Chrome (36px) */}
      <header className="flex min-h-9 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <Lock
            className={cn("size-3.5 shrink-0", isHttps ? "text-online" : "text-text-muted")}
            aria-hidden
          />
          <span className="max-w-[180px] truncate font-mono text-[11px] text-text-secondary sm:max-w-[280px]">
            {handoff.url || "about:blank"}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-stage px-2 py-0.5 font-mono text-[11px] tabular-nums text-foreground">
            <span className="size-1.5 animate-pulse rounded-full bg-online" aria-hidden />
            <span>LIVE · {viewportW}×{viewportH}</span>
          </span>
          <span className="shrink-0 rounded-full border border-attention-border bg-attention-bg px-2 py-0.5 font-mono text-[11px] text-attention">
            已暂停计时
          </span>
        </div>
        <span className="hidden shrink-0 text-[11px] font-medium text-text-muted sm:inline">
          {hintText}
        </span>
      </header>

      {/* Concise Context Banner (Title + Message) */}
      {(handoff.title || handoff.message) && (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-hairline bg-composer px-3.5 py-2">
          <span className="text-xs font-semibold text-foreground">{handoff.title}</span>
          {handoff.message && (
            <span className="text-xs text-text-secondary">{handoff.message}</span>
          )}
        </div>
      )}

      {/* Scaled 16:10 Interactive Live Remote Browser Canvas */}
      <HandoffLiveCanvas snapshotDataUrl={handoff.snapshotDataUrl} />

      {/* Conditional Verification Code Bar (ONLY for verification_code / codeHint) */}
      {needsCode && (
        <form
          onSubmit={handleSubmit}
          className="flex flex-wrap items-center gap-2 border-t border-hairline bg-card/60 px-3.5 py-2.5 sm:flex-nowrap"
        >
          <label
            htmlFor={`handoff-code-${handoff.id}`}
            className="shrink-0 text-xs font-medium text-foreground"
          >
            验证码
          </label>
          <input
            id={`handoff-code-${handoff.id}`}
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder={handoff.codeHint ?? "输入 6 位验证码…"}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            disabled={busy !== null}
            className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-stage px-3 font-mono text-xs text-foreground placeholder:text-text-muted focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/30 disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={busy !== null || code.trim() === ""}
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full bg-primary px-3.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {busy === "submit_code" ? <Spinner className="size-3.5" /> : null}
            提交验证码并继续
          </button>
        </form>
      )}

      {/* Single-Row Action Footer (48px) */}
      <footer className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-t border-border bg-composer px-3.5 py-2 sm:px-4">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void resolve("continue")}
            disabled={busy !== null}
            className="inline-flex items-center justify-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {busy === "continue" ? <Spinner className="size-3.5" /> : null}
            {continueLabel}
          </button>
          <button
            type="button"
            onClick={() => {
              setWindowOpen(true);
              onOpen?.();
            }}
            className="rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-selected hover:text-foreground"
          >
            放大窗口接管 ↗
          </button>
        </div>
        <button
          type="button"
          onClick={() => void resolve("abort")}
          disabled={busy !== null}
          className="rounded-full border border-destructive/50 bg-stage px-3 py-1.5 text-xs font-medium text-destructive transition-opacity hover:opacity-85 disabled:opacity-40"
        >
          中止任务
        </button>
      </footer>
    </section>
  );
}
