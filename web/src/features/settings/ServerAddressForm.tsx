import { useMemo, useState, type FormEvent } from "react";
import { CheckCircle2, PlugZap, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { looksLikePairLink, parsePairLink } from "@/lib/pair-link";
import { cn } from "@/lib/utils";
import {
  useConnectionStore,
  type ConnectionTestResult,
} from "@/store/connection";

type ServerAddressFormProps = {
  initialUrl?: string;
  submitLabel?: string;
  compact?: boolean;
  onSaved?: (url: string) => void;
};

export function ServerAddressForm({
  initialUrl = "",
  submitLabel = "保存并连接",
  compact = false,
  onSaved,
}: ServerAddressFormProps) {
  const saveServerUrl = useConnectionStore((state) => state.saveServerUrl);
  const testConnection = useConnectionStore((state) => state.testConnection);
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  const [url, setUrl] = useState(initialUrl || baseUrl);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);

  const pairPreview = useMemo(() => {
    if (!looksLikePairLink(url)) return null;
    const parsed = parsePairLink(url);
    return parsed.ok ? parsed.params : null;
  }, [url]);

  const runTest = async () => {
    setError(null);
    setTesting(true);
    setTestResult(null);
    try {
      const result = await testConnection(url);
      setTestResult(result);
      if (!result.ok) setError(null);
    } finally {
      setTesting(false);
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setError(null);
    setSaving(true);
    try {
      const result = await saveServerUrl(url);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      onSaved?.(result.url);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={save} className="space-y-2.5">
      <div>
        <label
          htmlFor="server-url"
          className="mb-1.5 block text-[11.5px] font-medium text-text-muted"
        >
          配对新节点（粘贴 EasyTier 配对链接或本机地址）
        </label>
        <textarea
          id="server-url"
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            setError(null);
            setTestResult(null);
          }}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData("text");
            if (!looksLikePairLink(pasted)) return;
            event.preventDefault();
            const parsed = parsePairLink(pasted);
            setUrl(parsed.ok ? parsed.link : pasted.trim());
            setError(parsed.ok ? null : parsed.message);
            setTestResult(null);
          }}
          placeholder="aster://pair?net=… 或 http://localhost:8787"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          rows={compact ? 2 : 3}
          className={cn(
            "flex w-full resize-y rounded-xl border border-border bg-composer px-3 py-2 font-mono text-xs text-foreground outline-none transition-colors placeholder:text-text-muted focus-visible:border-foreground/40 disabled:cursor-not-allowed disabled:opacity-50",
            compact ? "min-h-[56px]" : "min-h-20 text-sm",
          )}
        />
        {!compact && (
          <p className="mt-1.5 text-[11px] leading-relaxed text-text-muted">
            从服务器日志复制 <code className="font-mono">aster://pair</code>{" "}
            配对链接粘贴到这里，桌面端与 Android 会自动通过 EasyTier 无 TUN 组网直连，无需密码登录。
          </p>
        )}
        {pairPreview && (
          <p className="mt-1.5 font-mono text-[11px] leading-relaxed text-online">
            已识别配对链接 · 网络 {pairPreview.networkName} · {pairPreview.targetHost}:
            {pairPreview.targetPort}
          </p>
        )}
      </div>

      {error && (
        <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          {error}
        </p>
      )}

      {testResult && (
        <div
          className={
            testResult.ok
              ? "flex items-start gap-2 rounded-lg border border-online/30 bg-online/10 px-2.5 py-2 text-xs text-online"
              : "flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
          }
        >
          {testResult.ok ? (
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
          ) : (
            <XCircle className="mt-0.5 size-3.5 shrink-0" />
          )}
          <span>
            {testResult.ok
              ? `连接成功 · 版本 ${testResult.version} · ${testResult.latencyMs} ms`
              : `连接失败：${testResult.message}`}
          </span>
        </div>
      )}

      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 rounded-full border-border bg-shell px-3 text-xs"
          onClick={() => void runTest()}
          disabled={testing || saving || url.trim() === ""}
        >
          {testing ? <Spinner className="size-3" /> : <PlugZap className="size-3.5" />}
          测试
        </Button>
        <Button
          type="submit"
          size="sm"
          className="h-8 flex-1 rounded-full bg-primary text-xs font-medium text-primary-foreground hover:opacity-90"
          disabled={saving || testing || url.trim() === ""}
        >
          {saving ? <Spinner className="size-3" /> : null}
          {saving ? "连接中…" : submitLabel}
        </Button>
      </div>
    </form>
  );
}
