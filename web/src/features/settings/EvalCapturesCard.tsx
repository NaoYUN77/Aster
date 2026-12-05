import { useCallback, useEffect, useState } from "react";
import { Check, ChevronDown, Copy, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  deleteEvalCapture,
  evalTagLabel,
  listEvalCaptures,
  summarizeCaptures,
  type EvalCaptureRecord,
} from "@/api/evals";
import { getApiConfig } from "@/api/client";
import { errorText } from "@/api/errors";
import { formatExpiry } from "@/lib/time";
import { cn } from "@/lib/utils";

const MAX_ITEMS = 20;

function cliSnippet(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "") || "http://127.0.0.1:8787";
  return `npx tsx evals/import-captures.ts --from-url ${base}`;
}

function snippetOf(item: EvalCaptureRecord): string {
  const text = item.note ?? item.assistantOutput ?? item.userInput ?? "";
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

/** 单条捕获记录（纯渲染，便于测试）。 */
export function EvalCaptureRow({
  item,
  deleting,
  onDelete,
}: {
  item: EvalCaptureRecord;
  deleting: boolean;
  onDelete: (id: string) => void;
}) {
  const bad = item.verdict === "bad";
  return (
    <div
      className="rounded-xl border border-hairline bg-shell px-3 py-2"
      data-eval-capture-row={item.verdict}
    >
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-medium",
            bad
              ? "border-destructive/30 bg-destructive/10 text-destructive"
              : "border-online/30 bg-online/10 text-online",
          )}
        >
          {bad ? "Bad" : "Golden"}
        </span>
        {(item.tags ?? []).map((tag) => (
          <span
            key={tag}
            className="rounded-full border border-border bg-card px-1.5 py-0.5 text-[10.5px] text-text-secondary"
          >
            {evalTagLabel(tag)}
          </span>
        ))}
        <span className="ml-auto shrink-0 font-mono text-[10.5px] text-text-muted">
          {item.capturedAt ? formatExpiry(Date.parse(item.capturedAt)) : ""}
        </span>
        <button
          type="button"
          aria-label="删除该捕获"
          disabled={deleting}
          onClick={() => onDelete(item.id)}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-card hover:text-destructive disabled:opacity-50"
        >
          {deleting ? <Spinner className="size-3" /> : <Trash2 className="size-3" />}
        </button>
      </div>
      {snippetOf(item) !== "" && (
        <p className="mt-1.5 truncate text-[11.5px] text-text-secondary" title={item.note}>
          {snippetOf(item)}
        </p>
      )}
    </div>
  );
}

/**
 * 常规设置里的「评测样本」卡片内容：默认一行摘要，展开后查看/删除近期捕获，
 * 底部给出可复制的 CLI 导入命令。
 */
export function EvalCapturesCard() {
  const [items, setItems] = useState<EvalCaptureRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const { items } = await listEvalCaptures();
      setItems(items);
      setError(null);
    } catch (err) {
      setError(errorText(null, err instanceof Error ? err.message : null));
      setItems([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onDelete = async (id: string) => {
    setDeletingId(id);
    try {
      await deleteEvalCapture(id);
      setItems((prev) => prev?.filter((item) => item.id !== id) ?? []);
    } catch (err) {
      toast.error(errorText(null, err instanceof Error ? err.message : null));
    } finally {
      setDeletingId(null);
    }
  };

  const snippet = cliSnippet(getApiConfig().baseUrl);
  const copySnippet = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* 剪贴板权限失败静默 */
    }
  };

  const summary = summarizeCaptures(items ?? []);

  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-text-secondary">
          {items === null ? "加载中…" : error !== null ? error : summary.text}
        </p>
        <Button
          variant="outline"
          size="sm"
          className="h-7 shrink-0 rounded-full border-border bg-shell px-3 text-[11.5px]"
          onClick={() => setExpanded((prev) => !prev)}
          disabled={items === null}
        >
          {expanded ? "收起" : "查看"}
          <ChevronDown
            className={cn("size-3 transition-transform", expanded && "rotate-180")}
          />
        </Button>
      </div>

      {expanded && items !== null && (
        <div className="mt-3 space-y-2" data-eval-capture-list="true">
          {items.length === 0 && (
            <p className="text-[11.5px] text-text-muted">暂无捕获样本</p>
          )}
          {items.slice(0, MAX_ITEMS).map((item) => (
            <EvalCaptureRow
              key={item.id}
              item={item}
              deleting={deletingId === item.id}
              onDelete={(id) => void onDelete(id)}
            />
          ))}
          <div className="flex items-center gap-2 rounded-xl border border-hairline bg-shell px-2.5 py-1.5">
            <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-text-secondary">
              {snippet}
            </code>
            <button
              type="button"
              aria-label="复制导入命令"
              onClick={() => void copySnippet()}
              className="flex size-6 shrink-0 items-center justify-center rounded-lg border border-hairline bg-card text-text-muted transition-colors hover:text-foreground"
            >
              {copied ? <Check className="size-3 text-online" /> : <Copy className="size-3" />}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
