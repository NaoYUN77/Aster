import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, Globe, KeyRound, Lock, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import type { CredentialRequest } from "@/api/connectors";
import { userFacingMessage } from "@/api/errors";
import {
  cancelSecretInjection,
  submitSecretInjection,
  type SecretInjectionCancelReason,
  type SecretInjectionRequestView,
} from "@/api/secrets";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  SheetContent,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { playCue } from "@/lib/sound";
import { useMediaQuery } from "@/lib/use-media-query";
import { cn } from "@/lib/utils";
import { useCredentialStore } from "@/store/credential";

const USAGE_LABEL: Record<SecretInjectionRequestView["usage"], string> = {
  browser: "浏览器盲填",
  http: "HTTP 请求",
  both: "通用",
};

function formatClock(remainingMs: number): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * 真实安全盲注弹窗主体（secret.injection.requested / snapshot.pendingSecretInjections）：
 * - 展示用途、允许域名 badge、usage badge 与到期倒计时；
 * - 动态多字段（secret → password，非 secret → text，autoComplete=off）；
 * - 可选「加密保存供后续复用（仅限上述域名）」（默认不勾，服务端未开启时隐藏）；
 * - 明文仅直达服务端加密保险箱；关闭后立即清空 React state。
 */
function SecretInjectionBody({ request }: { request: SecretInjectionRequestView }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [persist, setPersist] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const settledRef = useRef(false);
  const totalRef = useRef(0);

  // 新请求：重置输入、错误与倒计时基准。
  useEffect(() => {
    settledRef.current = false;
    totalRef.current = Math.max(request.expiresAt - Date.now(), 1);
    setValues({});
    setPersist(false);
    setErrorMessage(null);
    setSubmitting(false);
    setNow(Date.now());
  }, [request]);

  // 倒计时；回到前台时立即校正。
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 500);
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", tick);
    };
  }, []);

  const closeWith = (reason: SecretInjectionCancelReason) => {
    if (settledRef.current) return;
    settledRef.current = true;
    useCredentialStore.getState().clear(request.id);
    // 立即清空明文 state，不留在组件内存里。
    setValues({});
    setPersist(false);
    if (reason === "timeout") {
      playCue("error");
      toast.info("安全注入请求已超时", { description: "可让任务重新发起凭据请求" });
      void cancelSecretInjection(request.id, { reason: "timeout" }).catch(() => undefined);
    } else if (reason === "denied") {
      toast.info("已拒绝这次凭据请求");
      void cancelSecretInjection(request.id, { reason: "denied" }).catch(() => undefined);
    } else {
      void cancelSecretInjection(request.id, { reason: "cancelled" }).catch(() => undefined);
    }
  };

  const remainingMs = request.expiresAt - now;
  const expired = remainingMs <= 0;

  useEffect(() => {
    if (!expired) return;
    closeWith("timeout");
    // closeWith 内部读取最新 pending 并用 settledRef 去重。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expired]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting || settledRef.current) return;

    for (const field of request.fields) {
      const required = field.required !== false;
      if (required && (values[field.key] ?? "").trim() === "") {
        setErrorMessage(`请填写「${field.label}」`);
        return;
      }
    }

    setSubmitting(true);
    setErrorMessage(null);
    const submittedValues = { ...values };
    const submittedPersist = persist && request.allowPersist;
    try {
      await submitSecretInjection(request.id, {
        values: submittedValues,
        ...(submittedPersist ? { persist: true } : {}),
      });
      settledRef.current = true;
      useCredentialStore.getState().clear(request.id);
      setValues({});
      setPersist(false);
      playCue("success");
      toast.success("凭据已安全注入", {
        description: submittedPersist
          ? "已加密保存供后续复用，可在「连接」页随时吊销"
          : "仅保存在服务端内存，任务结束即销毁",
      });
    } catch (error) {
      playCue("error");
      setErrorMessage(userFacingMessage(error));
    } finally {
      // 提交后立刻丢弃本地副本引用。
      for (const key of Object.keys(submittedValues)) submittedValues[key] = "";
      setSubmitting(false);
    }
  };

  const totalMs = totalRef.current > 0 ? totalRef.current : 120_000;
  const ratio = Math.max(0, Math.min(1, remainingMs / totalMs));
  const urgent = remainingMs > 0 && remainingMs <= 30_000;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-start gap-3 pr-6">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-warning/15 text-warning">
          <ShieldAlert className="size-5" />
        </div>
        <div className="min-w-0">
          <DialogTitle className="text-base font-semibold">安全注入凭据</DialogTitle>
          <DialogDescription className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {request.purpose}
            <span className="mt-0.5 block text-[11px]">由 {request.requestedBy} 发起</span>
          </DialogDescription>
        </div>
      </div>

      <div className="mt-4 space-y-2 rounded-2xl bg-secondary p-3.5 text-xs">
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">用途范围</span>
          <Badge variant="warning" className="rounded-full">
            {USAGE_LABEL[request.usage]}
          </Badge>
        </div>
        <div className="flex items-start justify-between gap-3">
          <span className="pt-0.5 text-muted-foreground">允许域名</span>
          <div className="flex max-w-[70%] flex-wrap justify-end gap-1.5">
            {request.targetDomains.map((domain) => (
              <Badge
                key={domain}
                variant="outline"
                className="rounded-full font-mono text-[10px]"
              >
                <Globe className="size-3" />
                {domain}
              </Badge>
            ))}
          </div>
        </div>
      </div>

      <div className="mt-4">
        <div className="mb-1.5 flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground">剩余时间</span>
          <span
            className={cn("tabular-nums", urgent ? "text-destructive" : "text-muted-foreground")}
            aria-live="polite"
          >
            {formatClock(remainingMs)}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-secondary" aria-hidden>
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-500 ease-linear",
              urgent ? "bg-destructive" : "bg-primary",
            )}
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
      </div>

      <form onSubmit={(event) => void handleSubmit(event)} className="mt-4 space-y-2.5">
        {request.fields.map((field, index) => (
          <div key={field.key} className="space-y-1.5">
            <label
              htmlFor={`secret-field-${field.key}`}
              className="text-[11px] font-medium text-muted-foreground"
            >
              {field.label}
              {field.required === false && (
                <span className="ml-1 text-text-muted">（可选）</span>
              )}
            </label>
            <Input
              id={`secret-field-${field.key}`}
              name={`secret-field-${field.key}`}
              type={field.secret ? "password" : "text"}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore="true"
              value={values[field.key] ?? ""}
              onChange={(event) =>
                setValues((prev) => ({ ...prev, [field.key]: event.target.value }))
              }
              placeholder={field.placeholder ?? (field.secret ? "输入后仅进入加密保险箱" : "")}
              className="h-11 rounded-2xl bg-secondary"
              disabled={submitting}
              autoFocus={index === 0}
            />
          </div>
        ))}

        {errorMessage && (
          <p className="flex items-start gap-1.5 text-[11px] text-destructive">
            <AlertTriangle className="mt-0.5 size-3 shrink-0" />
            {errorMessage}
          </p>
        )}

        {request.allowPersist && (
          <label className="flex cursor-pointer items-start gap-2.5 rounded-2xl bg-secondary px-3 py-2.5 text-[11px] leading-relaxed text-foreground">
            <input
              type="checkbox"
              checked={persist}
              onChange={(event) => setPersist(event.target.checked)}
              disabled={submitting}
              className="mt-0.5 size-3.5 shrink-0 accent-primary"
            />
            <span>
              加密保存供后续复用（仅限上述域名）
              <span className="mt-0.5 block text-muted-foreground">
                不勾选则仅在本次任务内存中临时保存
              </span>
            </span>
          </label>
        )}

        <p className="flex items-start gap-1.5 rounded-2xl bg-secondary px-3 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
          <Lock className="mt-0.5 size-3 shrink-0" />
          <span>明文仅直达服务端加密保险箱，绝不进入模型对话与日志。</span>
        </p>

        <Button
          type="submit"
          className="h-11 w-full rounded-full"
          disabled={
            submitting ||
            request.fields.some(
              (field) =>
                field.required !== false && (values[field.key] ?? "").trim() === "",
            )
          }
        >
          {submitting ? <Spinner /> : <KeyRound />}
          安全注入并继续
        </Button>

        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-10 flex-1 rounded-full"
            disabled={submitting}
            onClick={() => closeWith("denied")}
          >
            拒绝
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="h-10 flex-1 rounded-full"
            disabled={submitting}
            onClick={() => closeWith("cancelled")}
          >
            取消
          </Button>
        </div>
      </form>
    </div>
  );
}

/** 旧版 mock `credential.request` 演示弹窗主体（保持兼容，不提交到任何服务器）。 */
function LegacyMockBody({ pending }: { pending: CredentialRequest }) {
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const settledRef = useRef<string | null>(null);
  const totalRef = useRef(0);
  const lastIdRef = useRef<string | null>(null);

  // 新请求：重置输入、错误与倒计时基准。
  useEffect(() => {
    if (lastIdRef.current === pending.requestId) return;
    lastIdRef.current = pending.requestId;
    settledRef.current = null;
    totalRef.current = Math.max(pending.expiresAt - Date.now(), 1);
    setToken("");
    setErrorMessage(null);
    setSubmitting(false);
    setNow(Date.now());
  }, [pending]);

  // 倒计时；回到前台时立即校正（MVP 的前台恢复）。
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 500);
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", tick);
    };
  }, []);

  const cancel = (reason: "denied" | "cancelled" | "timeout") => {
    const current = useCredentialStore.getState().pending;
    if (!current) return;
    if (settledRef.current === current.requestId) return;
    settledRef.current = current.requestId;

    useCredentialStore.getState().clear(current.requestId);
    setToken("");

    if (reason === "timeout") {
      playCue("error");
      toast.info("凭据请求已超时", {
        description: "本次 Mock 请求已结束",
      });
    } else if (reason === "denied") {
      toast.info("已拒绝这次 Mock 凭据请求");
    }
  };

  const remainingMs = pending.expiresAt - now;
  const expired = remainingMs <= 0;

  useEffect(() => {
    if (!expired) return;
    void cancel("timeout");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expired]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const current = useCredentialStore.getState().pending;
    if (!current || submitting) return;

    const value = token.trim();
    if (value === "") {
      setErrorMessage("请输入访问令牌");
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    settledRef.current = current.requestId;
    useCredentialStore.getState().clear(current.requestId);
    setToken("");
    setSubmitting(false);
    playCue("success");
    toast.success("Mock 凭据请求已完成", {
      description: "输入内容未提交到服务器，也未保存在本设备",
    });
  };

  const totalMs = totalRef.current > 0 ? totalRef.current : 120_000;
  const ratio = Math.max(0, Math.min(1, remainingMs / totalMs));
  const urgent = remainingMs > 0 && remainingMs <= 30_000;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-start gap-3 pr-6">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-warning/15 text-warning">
          <ShieldAlert className="size-5" />
        </div>
        <div className="min-w-0">
          <DialogTitle className="text-base font-semibold">Mock 凭据请求</DialogTitle>
          <DialogDescription className="mt-1 text-xs leading-relaxed text-muted-foreground">
            这是 mock 服务为 <span className="font-medium text-foreground">{pending.tool}</span>{" "}
            触发的测试弹窗。真实 OAuth 连接器不会产生此请求。
          </DialogDescription>
        </div>
      </div>

      <div className="mt-4 space-y-2 rounded-2xl bg-secondary p-3.5 text-xs">
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">连接器</span>
          <span className="font-medium">{pending.connector.name}</span>
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">工具</span>
          <code className="truncate font-sans text-[11px] font-medium">{pending.tool}</code>
        </div>
        {pending.accountHint && (
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted-foreground">账号</span>
            <span className="truncate font-sans text-[11px]">{pending.accountHint}</span>
          </div>
        )}
        {pending.reason && (
          <p className="border-t border-border pt-2 text-[11px] leading-relaxed text-muted-foreground">
            {pending.reason}
          </p>
        )}
      </div>

      {pending.scopes.length > 0 && (
        <div className="mt-3">
          <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">需要的权限</div>
          <div className="flex flex-wrap gap-1.5">
            {pending.scopes.map((scope) => (
              <Badge key={scope} variant="outline" className="rounded-full font-sans text-[10px]">
                {scope}
              </Badge>
            ))}
          </div>
        </div>
      )}

      <div className="mt-4">
        <div className="mb-1.5 flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground">剩余时间</span>
          <span
            className={cn("tabular-nums", urgent ? "text-destructive" : "text-muted-foreground")}
            aria-live="polite"
          >
            {formatClock(remainingMs)}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-secondary" aria-hidden>
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-500 ease-linear",
              urgent ? "bg-destructive" : "bg-primary",
            )}
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
      </div>

      <form onSubmit={(event) => void handleSubmit(event)} className="mt-4 space-y-2.5">
        <label htmlFor="credential-token" className="text-[11px] font-medium text-muted-foreground">
          访问令牌（仅 Mock）
        </label>
        <Input
          id="credential-token"
          name="credential-token"
          type="password"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          data-lpignore="true"
          data-1p-ignore="true"
          value={token}
          onChange={(event) => setToken(event.target.value)}
          placeholder="粘贴或输入令牌"
          aria-invalid={errorMessage !== null}
          className="h-11 rounded-2xl bg-secondary"
          disabled={submitting}
          autoFocus
        />

        {errorMessage && (
          <p className="flex items-start gap-1.5 text-[11px] text-destructive">
            <AlertTriangle className="mt-0.5 size-3 shrink-0" />
            {errorMessage}
          </p>
        )}

        <p className="flex items-start gap-1.5 rounded-2xl bg-secondary px-3 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
          <Lock className="mt-0.5 size-3 shrink-0" />
          <span>
            Mock 模式：输入内容不会提交到服务器，也不会保存在本设备或写入日志。
          </span>
        </p>

        <Button type="submit" className="h-11 w-full rounded-full" disabled={submitting || token.trim() === ""}>
          {submitting ? <Spinner /> : <KeyRound />}
          完成 Mock 请求
        </Button>

        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-10 flex-1 rounded-full"
            disabled={submitting}
            onClick={() => void cancel("denied")}
          >
            拒绝
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="h-10 flex-1 rounded-full"
            disabled={submitting}
            onClick={() => void cancel("cancelled")}
          >
            取消
          </Button>
        </div>
      </form>
    </div>
  );
}

/**
 * 全局凭据弹窗：
 * - 真实安全盲注 `secret.injection.requested`（优先）→ SecretInjectionBody；
 * - 旧版 mock `credential.request` 演示（兼容保留）→ LegacyMockBody。
 */
export function CredentialRequestDialog({
  suppressInjection = false,
}: {
  /** 在对话主页面由内联 SecretInjectionCapsule 承接，避免重复弹出模态框。 */
  suppressInjection?: boolean;
} = {}) {
  const pending = useCredentialStore((state) => state.pending);
  const pendingInjection = useCredentialStore((state) => state.pendingInjection);
  const isDesktop = useMediaQuery("(min-width: 640px)");

  const effectiveInjection = suppressInjection ? null : pendingInjection;
  const body = effectiveInjection ? (
    <SecretInjectionBody request={effectiveInjection} />
  ) : pending ? (
    <LegacyMockBody pending={pending} />
  ) : null;

  const handleOpenChange = (open: boolean) => {
    if (open) return;
    // 用户点遮罩/右上角关闭：真实盲注走 cancel，mock 走本地 clear。
    if (effectiveInjection) {
      const id = effectiveInjection.id;
      useCredentialStore.getState().clear(id);
      void cancelSecretInjection(id, { reason: "cancelled" }).catch(() => undefined);
      return;
    }
    if (pending) {
      useCredentialStore.getState().clear(pending.requestId);
    }
  };

  const open = effectiveInjection !== null || pending !== null;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {isDesktop ? (
        <DialogContent
          className="z-[70] max-h-[92dvh] max-w-md overflow-y-auto rounded-3xl"
          overlayClassName="z-[70]"
        >
          {body}
        </DialogContent>
      ) : (
        <SheetContent className="z-[70] max-h-[92dvh] rounded-t-3xl" overlayClassName="z-[70]">
          <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-3">{body}</div>
        </SheetContent>
      )}
    </Dialog>
  );
}
