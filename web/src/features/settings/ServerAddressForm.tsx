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
  onSaved?: (url: string) => void;
};

export function ServerAddressForm({
  initialUrl = "",
  submitLabel = "保存并继续",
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
    if (!looksLikePairLink(url)) {
      // validateServerUrl is applied inside testConnection for ordinary URLs.
    }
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
    <form onSubmit={save} className="space-y-3">
      <div>
        <label htmlFor="server-url" className="mb-1.5 block text-xs font-medium text-muted-foreground">
          配对链接或服务器地址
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
          rows={3}
          className={cn(
            "flex min-h-20 w-full resize-y rounded-md border border-input bg-card px-3 py-2 font-mono text-sm shadow-xs outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50",
          )}
        />
        <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
          从服务器日志里复制 <code className="font-mono">aster://pair</code>{" "}
          链接并粘贴到这里，桌面端和 Android 会用 EasyTier 无 TUN 组网转发到本机回环地址（http://127.0.0.1）。本机开发仍可直接填写{" "}
          <code className="font-mono">http://localhost:8787</code>。
        </p>
        {pairPreview && (
          <p className="mt-1.5 text-[11px] leading-relaxed text-success">
            已识别配对链接 · 网络 {pairPreview.networkName} · 目标 {pairPreview.targetHost}:
            {pairPreview.targetPort}
          </p>
        )}
      </div>

      {error && (
        <p className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">{error}</p>
      )}

      {testResult && (
        <div
          className={
            testResult.ok
              ? "flex items-start gap-2 rounded-md bg-success/10 px-2.5 py-2 text-xs text-success"
              : "flex items-start gap-2 rounded-md bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
          }
        >
          {testResult.ok ? (
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
          ) : (
            <XCircle className="mt-0.5 size-3.5 shrink-0" />
          )}
          <span>
            {testResult.ok
              ? `连接成功 · 服务版本 ${testResult.version} · ${testResult.latencyMs} ms`
              : `连接失败：${testResult.message}`}
          </span>
        </div>
      )}

      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" onClick={() => void runTest()} disabled={testing || saving}>
          {testing ? <Spinner /> : <PlugZap className="size-3.5" />}
          测试连接
        </Button>
        <Button type="submit" className="flex-1" disabled={saving || testing || url.trim() === ""}>
          {saving ? <Spinner /> : null}
          {saving ? "连接中…" : submitLabel}
        </Button>
      </div>
    </form>
  );
}
