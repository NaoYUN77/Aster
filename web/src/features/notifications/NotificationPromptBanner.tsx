import { useState } from "react";
import { Bell, X } from "lucide-react";
import { toast } from "sonner";
import { NOTIFICATION_BANNER_COPY } from "@/features/chat/chat-layout";
import { playCue } from "@/lib/sound";
import { cn } from "@/lib/utils";
import { useNotificationStore } from "@/store/notifications";

/**
 * 系统通知引导条：放在顶栏和消息列表之间（对话列顶部），不要放回输入框上方。
 */
export function NotificationPromptBanner({ className }: { className?: string }) {
  const hydrated = useNotificationStore((state) => state.hydrated);
  const permission = useNotificationStore((state) => state.permission);
  const bannerDismissed = useNotificationStore((state) => state.bannerDismissed);
  const requestPermission = useNotificationStore((state) => state.requestPermission);
  const dismissBanner = useNotificationStore((state) => state.dismissBanner);
  const [requesting, setRequesting] = useState(false);

  if (!hydrated || permission !== "default" || bannerDismissed) return null;

  const handleEnable = async () => {
    if (requesting) return;
    setRequesting(true);
    try {
      const next = await requestPermission();
      if (next === "granted") {
        playCue("success");
        toast.success("已开启系统提醒通知");
      } else if (next === "denied") {
        toast.info("通知权限被拒绝，可随时在浏览器或系统设置中开启");
      }
    } finally {
      setRequesting(false);
    }
  };

  return (
    <div
      className={cn(
        "flex w-full items-center justify-between gap-2 py-1.5 text-[11.5px]",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5 text-text-secondary">
        <Bell className="size-3.5 shrink-0 text-primary" aria-hidden />
        <span className="truncate">{NOTIFICATION_BANNER_COPY}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          disabled={requesting}
          onClick={() => void handleEnable()}
          className="inline-flex h-6 items-center rounded-full bg-primary px-2.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {requesting ? "申请中…" : "开启"}
        </button>
        <button
          type="button"
          onClick={dismissBanner}
          aria-label="关闭通知引导"
          className="flex size-6 items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-selected hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
