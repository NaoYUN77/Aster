import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowUp, Square } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { isCapacitor } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { COMPOSER_PLACEHOLDER, chatColumnClass } from "./chat-layout";
import type { SendMode } from "./use-chat-actions";

const MAX_CHARS = 32_000;

/**
 * 桌面键鼠环境发送后保持输入框聚焦便于连发；
 * 手机端/触控端（Capacitor 原生壳、coarse pointer 或窄屏 <768px）发送后不得重新聚焦，
 * 避免软键盘在发出消息后再次弹出遮挡对话。
 */
export function shouldRefocusAfterSend(): boolean {
  if (typeof window === "undefined") return true;
  if (isCapacitor()) return false;
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  ) {
    return false;
  }
  return window.innerWidth >= 768;
}

type ComposerProps = {
  onSend: (text: string, mode: SendMode) => Promise<boolean>;
  onStop: () => void;
  activeStatus: "queued" | "running" | null;
  /** 输入框左下角插槽（例如内嵌模型选择器），保持 Composer 单测可独立渲染。 */
  leftSlot?: ReactNode;
  inspectorOpen?: boolean;
};

/** Enter = 排队，Ctrl/⌘+Enter = 立即插入，Shift+Enter = 换行。 */
export function sendModeForKey(event: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}): SendMode | null {
  if (event.key !== "Enter" || event.shiftKey) return null;
  return event.ctrlKey || event.metaKey ? "steer" : "queue";
}

export function ComposerActions({
  activeStatus,
  hasText,
  disabled,
  onStop,
  onSend,
}: {
  activeStatus: "queued" | "running" | null;
  hasText: boolean;
  disabled: boolean;
  onStop: () => void;
  onSend: (mode: SendMode) => void;
}) {
  const running = activeStatus === "running";
  const showRunningSend = running && hasText;
  const showSingleSend = activeStatus !== "running";

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {activeStatus !== null && (
        <Button
          type="button"
          size="icon"
          variant="secondary"
          className="size-8 shrink-0 rounded-full border border-border bg-card text-foreground hover:bg-selected sm:size-7"
          onClick={onStop}
          aria-label="停止回复"
          title="停止"
        >
          <Square className="size-3 fill-current" />
        </Button>
      )}
      {showRunningSend && (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 shrink-0 rounded-full border-border bg-card px-2.5 text-xs sm:h-7"
            disabled={disabled}
            onClick={() => onSend("queue")}
            aria-label="排队"
            title="排队发送（Enter）"
          >
            排队
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 shrink-0 rounded-full bg-primary px-2.5 text-xs text-primary-foreground sm:h-7"
            disabled={disabled}
            onClick={() => onSend("steer")}
            aria-label="立即插入"
            title="立即插入当前对话（Ctrl/⌘+Enter）"
          >
            立即插入
          </Button>
        </>
      )}
      {showSingleSend && (
        <Button
          type="button"
          size="icon"
          className="size-8 shrink-0 rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:bg-send-idle disabled:text-text-muted disabled:opacity-100 sm:size-7"
          disabled={disabled || !hasText}
          onClick={() => onSend("queue")}
          aria-label="发送"
          title="发送"
        >
          <ArrowUp className="size-3.5" />
        </Button>
      )}
    </div>
  );
}

export function Composer({ onSend, onStop, activeStatus, leftSlot, inspectorOpen = false }: ComposerProps) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [scrollable, setScrollable] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "auto";
    const next = Math.min(element.scrollHeight, 144);
    element.style.height = `${next}px`;
    setScrollable(element.scrollHeight > 144);
  }, [text]);

  const submit = async (requestedMode: SendMode) => {
    if (pending) return;
    const value = text;
    if (value.trim() === "") return;
    if (value.length > MAX_CHARS) {
      toast.error("消息太长，请缩短后重试");
      textareaRef.current?.focus();
      return;
    }

    const mode: SendMode =
      activeStatus === "running" ? requestedMode : "queue";
    const keepFocus = shouldRefocusAfterSend();

    setText("");
    if (!keepFocus) {
      textareaRef.current?.blur();
    }
    setPending(true);
    try {
      const ok = await onSend(value, mode);
      if (!ok) {
        setText((current) => (current === "" ? value : current));
        if (keepFocus) textareaRef.current?.focus();
      }
    } finally {
      setPending(false);
      if (keepFocus) {
        textareaRef.current?.focus();
      } else {
        textareaRef.current?.blur();
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    const mode = sendModeForKey(event);
    if (mode === null) return;
    event.preventDefault();
    void submit(mode);
  };

  const overLimit = text.length > MAX_CHARS;

  return (
    <div className="shrink-0 bg-stage safe-bottom">
      <div className={chatColumnClass(inspectorOpen, "composer")}>
        <div className="rounded-[24px] border border-border bg-composer transition-colors focus-within:border-foreground/30">
          <div className="px-4 pb-1 pt-2.5">
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={handleKeyDown}
              rows={1}
              placeholder={
                activeStatus === "running"
                  ? "补充或继续发消息…"
                  : COMPOSER_PLACEHOLDER
              }
              className={cn(
                "max-h-[min(8rem,22dvh)] min-h-[24px] w-full resize-none bg-transparent text-[14.5px] leading-relaxed text-foreground outline-none placeholder:text-text-muted",
                scrollable ? "overflow-y-auto" : "overflow-y-hidden",
              )}
              aria-label="消息输入框"
            />
          </div>

          <div className="flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5">
            <div className="min-w-0 flex-1">{leftSlot}</div>
            <ComposerActions
              activeStatus={activeStatus}
              hasText={text.trim() !== ""}
              disabled={pending || overLimit}
              onStop={onStop}
              onSend={(mode) => void submit(mode)}
            />
          </div>
        </div>

        {(activeStatus !== null || text.length > 28_000) && (
          <div className="mt-1.5 flex items-center justify-between px-2 text-[11px] text-text-muted">
            <span>
              {activeStatus === "running"
                ? "正在回复，Enter 排队，Ctrl/⌘+Enter 立即插入"
                : activeStatus === "queued"
                  ? "排队中，等待当前回复结束"
                  : ""}
            </span>
            {text.length > 28_000 && (
              <span className={cn("font-mono", overLimit && "text-destructive")}>
                {text.length.toLocaleString()} / {MAX_CHARS.toLocaleString()}
              </span>
            )}
          </div>
        )}
        {overLimit && (
          <p className="mt-1 px-2 text-[11px] text-destructive" role="alert">
            消息太长：最多 {MAX_CHARS.toLocaleString()} 字符，请缩短后重试
          </p>
        )}
      </div>
    </div>
  );
}
