import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, Eye, EyeOff, Lock, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { userFacingMessage } from "@/api/errors";
import {
  cancelSecretInjection,
  submitSecretInjection,
  type SecretInjectionCancelReason,
  type SecretInjectionRequestView,
} from "@/api/secrets";
import { Spinner } from "@/components/ui/spinner";
import { playCue } from "@/lib/sound";
import { cn } from "@/lib/utils";
import { useCredentialStore } from "@/store/credential";

const USAGE_LABEL: Record<SecretInjectionRequestView["usage"], string> = {
  browser: "浏览器盲填",
  http: "HTTP 请求",
  both: "通用",
};

function formatClock(remainingMs: number): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = String(Math.floor(seconds / 60)).padStart(2, "0");
  const secs = String(seconds % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

/**
 * 独立对话内联「安全盲注凭据」胶囊（严格对齐 piko-secret-injection-capsule.html，AC-24）：
 * - 与浏览器验证码接管卡彻底视觉解耦：冷灰微青细边框 + 锁图标 + 域名白名单 + 作用域徽标 + 倒计时；
 * - 支持多字段掩码输入与单字段显隐切换（autoComplete=off）；
 * - 可选「加密保存供后续复用（仅限上述域名）」（默认不勾选）；
 * - 提交后仅发送至服务端加密保险箱并立刻清空本地明文状态，响应绝不回显明文。
 */
export function SecretInjectionCapsule({
  className,
  request: requestProp,
}: {
  className?: string;
  request?: SecretInjectionRequestView | null;
}) {
  const storeRequest = useCredentialStore((state) => state.pendingInjection);
  const request = requestProp !== undefined ? requestProp : storeRequest;

  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [persist, setPersist] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const settledRef = useRef(false);

  const requestId = request?.id ?? null;

  useEffect(() => {
    settledRef.current = false;
    setValues({});
    setRevealed({});
    setPersist(false);
    setSubmitting(false);
    setErrorMessage(null);
    setNow(Date.now());
  }, [requestId]);

  useEffect(() => {
    if (!request) return;
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [request]);

  if (!request) return null;

  const remainingMs = request.expiresAt - now;
  const urgent = remainingMs > 0 && remainingMs <= 30_000;

  const cancelWith = (reason: SecretInjectionCancelReason) => {
    if (settledRef.current || submitting) return;
    settledRef.current = true;
    useCredentialStore.getState().clear(request.id);
    setValues({});
    setRevealed({});
    setPersist(false);
    if (reason === "denied") {
      toast.info("已拒绝这次凭据注入请求");
    }
    void cancelSecretInjection(request.id, { reason }).catch(() => undefined);
  };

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
      setRevealed({});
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
      for (const key of Object.keys(submittedValues)) submittedValues[key] = "";
      setSubmitting(false);
    }
  };

  const canSubmit =
    !submitting &&
    !request.fields.some(
      (field) => field.required !== false && (values[field.key] ?? "").trim() === "",
    );

  return (
    <section
      aria-label="安全盲注凭据"
      data-secret-injection-capsule="true"
      className={cn(
        "flex w-full flex-col gap-4 rounded-2xl border border-sky-500/30 bg-composer p-4 dark:border-sky-400/30 sm:gap-5 sm:p-6",
        className,
      )}
    >
      {/* Header Row */}
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Lock className="size-4 shrink-0 text-sky-500 dark:text-sky-400" aria-hidden />
          <h2 className="shrink-0 text-sm font-semibold text-foreground">安全盲注凭据</h2>
          {request.targetDomains.map((domain) => (
            <span
              key={domain}
              className="max-w-[220px] truncate rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-0.5 font-mono text-[11px] text-sky-700 dark:border-sky-400/30 dark:bg-sky-400/10 dark:text-sky-300"
            >
              仅限 {domain}
            </span>
          ))}
          <span className="shrink-0 rounded-full border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-text-secondary">
            {USAGE_LABEL[request.usage]}
          </span>
        </div>
        <span
          aria-live="polite"
          className={cn(
            "shrink-0 font-mono text-[11px] tabular-nums",
            urgent ? "text-destructive" : "text-text-muted",
          )}
        >
          {formatClock(remainingMs)}
        </span>
      </header>

      {/* Purpose line */}
      {request.purpose && (
        <p className="text-[13px] leading-relaxed text-text-secondary">{request.purpose}</p>
      )}

      {/* Multi-field Form */}
      <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-4">
        <div className="flex flex-col gap-3">
          {request.fields.map((field) => {
            const isMasked = field.secret && !revealed[field.key];
            return (
              <div key={field.key} className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor={`capsule-secret-${request.id}-${field.key}`}
                    className="text-[13px] font-medium text-foreground"
                  >
                    {field.label}
                    {field.required === false && (
                      <span className="ml-1 text-[11px] font-normal text-text-muted">（可选）</span>
                    )}
                  </label>
                  {field.placeholder && (
                    <span className="truncate font-mono text-[11px] text-text-muted">
                      {field.placeholder}
                    </span>
                  )}
                </div>

                <div className="flex h-11 items-center gap-2 rounded-xl border border-border bg-stage px-3.5 focus-within:border-sky-500/50 dark:focus-within:border-sky-400/50">
                  <input
                    id={`capsule-secret-${request.id}-${field.key}`}
                    name={field.key}
                    type={isMasked ? "password" : "text"}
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
                    placeholder={field.placeholder ?? (field.secret ? "输入后直达服务端加密保险箱" : "")}
                    disabled={submitting}
                    className="min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground placeholder:text-text-muted focus:outline-none disabled:opacity-50"
                  />
                  {field.secret && (
                    <button
                      type="button"
                      aria-label={isMasked ? `显示${field.label}` : `隐藏${field.label}`}
                      onClick={() =>
                        setRevealed((prev) => ({ ...prev, [field.key]: !prev[field.key] }))
                      }
                      className="flex size-7 shrink-0 items-center justify-center rounded text-text-muted transition-colors hover:text-foreground"
                    >
                      {isMasked ? (
                        <EyeOff className="size-4" aria-hidden />
                      ) : (
                        <Eye className="size-4" aria-hidden />
                      )}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {errorMessage && (
          <p className="flex items-center gap-1.5 text-xs text-destructive">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
            <span>{errorMessage}</span>
          </p>
        )}

        {/* Action Row */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          {request.allowPersist ? (
            <label className="flex min-w-0 cursor-pointer items-center gap-2 text-[13px] text-text-secondary">
              <input
                type="checkbox"
                checked={persist}
                onChange={(event) => setPersist(event.target.checked)}
                disabled={submitting}
                className="size-4 shrink-0 rounded border-border accent-primary"
              />
              <span className="truncate">加密保存供后续复用（仅限上述域名）</span>
            </label>
          ) : (
            <span />
          )}

          <div className="flex shrink-0 items-center gap-2.5">
            <button
              type="button"
              disabled={submitting}
              onClick={() => cancelWith("denied")}
              className="rounded-full px-3 py-2 text-xs font-medium text-text-muted transition-colors hover:text-foreground disabled:opacity-40"
            >
              拒绝
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="inline-flex items-center gap-1.5 rounded-full bg-primary px-5 py-2 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {submitting ? <Spinner className="size-3.5" /> : null}
              安全注入
            </button>
          </div>
        </div>
      </form>

      {/* Subtle Security Footer Note */}
      <footer className="flex items-start gap-2 border-t border-hairline pt-3.5 text-text-muted">
        <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span className="text-xs leading-relaxed">
          明文仅在服务端出站请求时按域名白名单注入，自动清洗响应回显，绝不写入聊天记录或模型上下文
        </span>
      </footer>
    </section>
  );
}
