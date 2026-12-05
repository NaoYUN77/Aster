import { useState } from "react";
import { Star, ThumbsDown } from "lucide-react";
import { toast } from "sonner";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import {
  BAD_CASE_TAGS,
  createEvalCapture,
  type EvalCaptureInput,
  type EvalFeedbackTag,
} from "@/api/evals";
import { errorText } from "@/api/errors";
import { cn } from "@/lib/utils";
import type { DisplayMessage } from "./use-display-messages";

/** ⭐/👎 捕获请求体：messageId 让服务端补齐 transcript 上下文，文本字段随点随存。 */
export function captureBodyFor(
  message: DisplayMessage,
  input: { verdict: "bad" | "good"; tags?: EvalFeedbackTag[]; note?: string },
  promptText?: string,
): EvalCaptureInput {
  return {
    verdict: input.verdict,
    ...(input.tags !== undefined && input.tags.length > 0 ? { tags: input.tags } : {}),
    ...(input.note !== undefined && input.note.trim() !== "" ? { note: input.note.trim() } : {}),
    messageId: message.id,
    ...(promptText !== undefined && promptText !== "" ? { userInput: promptText } : {}),
    ...(message.text !== "" ? { assistantOutput: message.text } : {}),
  };
}

const iconButtonClass =
  "inline-flex size-6 items-center justify-center rounded-full border border-transparent text-text-muted transition-colors hover:border-border hover:bg-shell hover:text-foreground disabled:opacity-50";

/**
 * 已完成的助手回复旁的捕获动作：⭐ 一键收入 Golden，👎 弹出极简标记面板存 Bad Case。
 * 全部单色、低存在感，与 Radical Calm 的元信息行并排。
 */
export function CaptureActions({
  message,
  promptText,
}: {
  message: DisplayMessage;
  /** 本轮回复对应的用户输入（就近上溯的 user 消息）。 */
  promptText?: string;
}) {
  const [golden, setGolden] = useState(false);
  const [badSaved, setBadSaved] = useState(false);
  const [open, setOpen] = useState(false);
  const [tags, setTags] = useState<ReadonlySet<EvalFeedbackTag>>(new Set());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const markGolden = async () => {
    if (busy || golden) return;
    setBusy(true);
    try {
      await createEvalCapture(
        captureBodyFor(message, { verdict: "good", tags: ["great_answer"] }, promptText),
      );
      setGolden(true);
    } catch (error) {
      toast.error(errorText(null, error instanceof Error ? error.message : null));
    } finally {
      setBusy(false);
    }
  };

  const toggleTag = (tag: EvalFeedbackTag) => {
    setTags((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
  };

  const saveBad = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await createEvalCapture(
        captureBodyFor(
          message,
          { verdict: "bad", tags: [...tags], note },
          promptText,
        ),
      );
      setBadSaved(true);
      setOpen(false);
      setTags(new Set());
      setNote("");
      toast.success("已记录 Bad Case");
    } catch (error) {
      toast.error(errorText(null, error instanceof Error ? error.message : null));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="inline-flex items-center gap-0.5" data-eval-capture="true">
      <button
        type="button"
        aria-label="收入 Golden"
        title={golden ? "已收 Golden" : "收入 Golden"}
        disabled={busy || golden}
        onClick={() => void markGolden()}
        className={cn(iconButtonClass, golden && "text-foreground")}
      >
        <Star className={cn("size-3", golden && "fill-current")} />
      </button>
      {golden && <span className="text-[10.5px] text-text-muted">已收 Golden</span>}

      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setTags(new Set());
            setNote("");
          }
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label="标记 Bad Case"
            title={badSaved ? "已记录 Bad Case" : "标记 Bad Case"}
            className={cn(iconButtonClass, badSaved && "text-foreground")}
          >
            <ThumbsDown className={cn("size-3", badSaved && "fill-current")} />
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-60 p-3" align="start" sideOffset={6}>
          <div className="flex flex-wrap gap-1.5">
            {BAD_CASE_TAGS.map((tag) => {
              const active = tags.has(tag.id);
              return (
                <button
                  key={tag.id}
                  type="button"
                  onClick={() => toggleTag(tag.id)}
                  className={cn(
                    "rounded-full border px-2 py-1 text-[11px] transition-colors",
                    active
                      ? "border-border bg-primary text-primary-foreground"
                      : "border-border bg-shell text-text-secondary hover:text-foreground",
                  )}
                >
                  {tag.label}
                </button>
              );
            })}
          </div>
          <input
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="一句话描述哪里不对（可选）"
            className="mt-2.5 h-8 w-full rounded-lg border border-border bg-shell px-2.5 text-xs text-foreground outline-none placeholder:text-text-muted focus:border-foreground/40"
          />
          <div className="mt-2.5 flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="h-7 rounded-full px-3 text-[11.5px] font-medium text-text-secondary transition-colors hover:text-foreground"
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void saveBad()}
              className="inline-flex h-7 items-center gap-1 rounded-full bg-primary px-3 text-[11.5px] font-medium text-primary-foreground transition-opacity disabled:opacity-50"
            >
              {busy && <Spinner className="size-3" />}
              保存
            </button>
          </div>
        </PopoverContent>
      </Popover>
    </span>
  );
}
