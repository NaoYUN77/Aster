import { useCallback, useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  getReplyStyle,
  MAX_CUSTOM_INSTRUCTIONS_CHARS,
  updateReplyStyle,
  type ReplyStylePreset,
  type ReplyStylePresetInfo,
} from "@/api/style";
import { errorText } from "@/api/errors";
import { cn } from "@/lib/utils";

/** 纯渲染的 2×2 / 4 列等宽预设网格，便于静态测试。 */
export function ReplyStylePresetGrid({
  presets,
  selected,
  onSelect,
}: {
  presets: readonly ReplyStylePresetInfo[];
  selected: ReplyStylePreset;
  onSelect: (preset: ReplyStylePreset) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4" data-reply-style-presets="true">
      {presets.map((preset) => {
        const active = preset.id === selected;
        return (
          <button
            key={preset.id}
            type="button"
            aria-pressed={active}
            onClick={() => onSelect(preset.id)}
            className={cn(
              "flex min-w-0 flex-col items-start gap-0.5 rounded-xl border px-2.5 py-2 text-left transition-colors",
              active
                ? "border-primary/60 bg-primary/10"
                : "border-border bg-shell hover:bg-selected",
            )}
          >
            <span
              className={cn(
                "text-[12.5px] font-medium",
                active ? "text-foreground" : "text-text-secondary",
              )}
            >
              {preset.label}
            </span>
            <span className="line-clamp-1 w-full truncate text-[10.5px] leading-snug text-text-muted">
              {preset.summary}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * 「回复风格」卡片内容：4 枚预设 + 可选自定义补充 + 保存。
 * 点击预设即时高亮，保存按钮负责与服务器同步并给出状态反馈。
 */
export function ReplyStyleCard() {
  const [presets, setPresets] = useState<readonly ReplyStylePresetInfo[]>([]);
  const [preset, setPreset] = useState<ReplyStylePreset>("crisp");
  const [custom, setCustom] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState(false);
  const savedTimer = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await getReplyStyle();
      setPresets(data.presets);
      setPreset(data.preset);
      setCustom(data.customInstructions);
      setLoaded(true);
    } catch (err) {
      setPresets([]);
      setLoaded(false);
      toast.error(errorText(null, err instanceof Error ? err.message : null));
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
    };
  }, [load]);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setSavedAt(false);
    try {
      const data = await updateReplyStyle({ preset, customInstructions: custom });
      setPresets(data.presets);
      setPreset(data.preset);
      setCustom(data.customInstructions);
      setSavedAt(true);
      if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
      savedTimer.current = window.setTimeout(() => setSavedAt(false), 1600);
    } catch (err) {
      toast.error(errorText(null, err instanceof Error ? err.message : null));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      {presets.length > 0 && (
        <ReplyStylePresetGrid presets={presets} selected={preset} onSelect={setPreset} />
      )}
      {!loaded && presets.length === 0 && (
        <p className="text-[11.5px] text-text-muted">加载中…</p>
      )}
      <textarea
        value={custom}
        onChange={(event) => setCustom(event.target.value.slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS))}
        placeholder="自定义风格补充（可选，如：技术问题直接给命令）"
        rows={2}
        maxLength={MAX_CUSTOM_INSTRUCTIONS_CHARS}
        className="w-full resize-none rounded-xl border border-border bg-shell px-3 py-2 text-xs text-foreground placeholder:text-text-muted focus:border-foreground/40 focus:outline-none"
      />
      <div className="flex items-center justify-end gap-2">
        {savedAt && (
          <span className="inline-flex items-center gap-1 text-[11px] text-online">
            <Check className="size-3" />
            已保存
          </span>
        )}
        <Button
          variant="outline"
          size="sm"
          className="h-8 rounded-full border-border bg-shell px-4 text-xs"
          disabled={!loaded || saving}
          onClick={() => void save()}
        >
          {saving ? <Spinner className="size-3" /> : null}
          {saving ? "保存中…" : "保存"}
        </Button>
      </div>
    </div>
  );
}
