import { useState } from "react";
import { FileText, Info, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { userFacingMessage } from "@/api/errors";
import type { SkillSummary } from "@/api/skills";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useDeleteSkill, useReloadSkills, useSkillDetail, useSkills } from "./use-skills";

function SkillViewDialog({
  name,
  open,
  onOpenChange,
}: {
  name: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const detailQuery = useSkillDetail(open ? name : null);
  const detail = detailQuery.data ?? null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogTitle className="flex items-center gap-2 text-sm font-semibold">
          <Sparkles className="size-4 text-text-muted" />
          {name}
        </DialogTitle>
        <DialogDescription className="sr-only">技能 SKILL.md 全文</DialogDescription>
        <div className="mt-3 max-h-[65vh] overflow-y-auto rounded-xl border border-border bg-shell p-3.5">
          {detailQuery.isPending ? (
            <div className="space-y-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-5/6" />
            </div>
          ) : detailQuery.isError ? (
            <p className="text-xs text-destructive">
              {userFacingMessage(detailQuery.error)}
            </p>
          ) : (
            <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-text-secondary">
              {detail?.body ?? ""}
            </pre>
          )}
        </div>
        {detail && detail.files.length > 0 && (
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {detail.files.map((file) => (
              <span
                key={file}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-shell px-1.5 py-0.5 font-mono text-[10px] text-text-secondary"
              >
                <FileText className="size-3" />
                {file}
              </span>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function SkillCard({
  skill,
  removing,
  onView,
  onRemove,
}: {
  skill: SkillSummary;
  removing: boolean;
  onView: () => void;
  onRemove: () => void;
}) {
  return (
    <article className="flex min-w-0 flex-col justify-between rounded-2xl border border-border bg-card p-4">
      <div className="min-w-0">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-hairline bg-shell text-foreground">
              <Sparkles className="size-4" />
            </span>
            <div className="min-w-0">
              <h3
                className="truncate text-sm font-semibold tracking-tight text-foreground"
                title={skill.name}
              >
                {skill.name}
              </h3>
              <span className="font-mono text-[11px] tabular-nums text-text-muted">
                {skill.files.length} 个附件
              </span>
            </div>
          </div>
        </div>
        <p
          className={cn(
            "mt-3 line-clamp-2 text-[12px] leading-relaxed",
            skill.description ? "text-text-secondary" : "text-text-muted",
          )}
        >
          {skill.description || "（无描述）"}
        </p>
      </div>

      <div className="mt-4 flex items-center justify-between gap-2 border-t border-hairline pt-3">
        <span className="font-mono text-[11px] text-text-muted">
          {skill.updatedAt
            ? new Date(skill.updatedAt).toLocaleDateString()
            : "—"}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onView}
            className="inline-flex h-7 items-center gap-1 rounded-full border border-border bg-shell px-3 text-[11.5px] font-medium text-text-secondary transition-colors hover:bg-selected hover:text-foreground"
          >
            查看
          </button>
          <button
            type="button"
            onClick={onRemove}
            disabled={removing}
            aria-label={`移除技能 ${skill.name}`}
            className="inline-flex h-7 items-center gap-1 rounded-full border border-border bg-shell px-2.5 text-[11.5px] font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
          >
            <Trash2 className="size-3" />
          </button>
        </div>
      </div>
    </article>
  );
}

/** 技能展示管理：纯展示 + 查看全文 + 刷新重载 + 移除（技能由 Agent 自行部署）。 */
export function SkillsSection() {
  const query = useSkills();
  const reloadMutation = useReloadSkills();
  const deleteMutation = useDeleteSkill();
  const [viewing, setViewing] = useState<string | null>(null);

  const skills = query.data?.items ?? [];

  return (
    <section aria-label="技能管理" className="space-y-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">技能</h2>
          <p className="mt-0.5 truncate font-mono text-[11px] text-text-muted">
            {query.data?.enabled === false ? "服务端未启用技能索引" : query.data?.dir ?? ""}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            if (!reloadMutation.isPending) reloadMutation.mutate();
          }}
          disabled={reloadMutation.isPending}
          aria-label="刷新技能索引"
          title="重新扫描技能目录"
          className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-text-muted transition-colors hover:bg-selected hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw
            className={cn(
              "size-3.5",
              (reloadMutation.isPending || query.isFetching) && "animate-spin",
            )}
          />
        </button>
      </div>

      {query.isError && !query.data && (
        <div className="flex items-start gap-2 rounded-2xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span className="flex-1">{userFacingMessage(query.error)}</span>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 rounded-full px-2.5 text-destructive"
            onClick={() => void query.refetch()}
          >
            重试
          </Button>
        </div>
      )}

      {query.isPending ? (
        <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((index) => (
            <div key={index} className="rounded-2xl border border-border bg-card p-4">
              <div className="flex items-start gap-3">
                <Skeleton className="size-9 rounded-xl" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-28" />
                  <Skeleton className="h-3 w-16" />
                </div>
              </div>
              <Skeleton className="mt-5 h-7 w-24 rounded-full" />
            </div>
          ))}
        </div>
      ) : skills.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/40 px-6 py-14 text-center">
          <div className="mb-3 flex size-10 items-center justify-center rounded-xl border border-border bg-card text-text-muted">
            <Sparkles className="size-4" />
          </div>
          <p className="text-sm font-medium text-foreground">暂无技能</p>
          <p className="mt-1.5 max-w-md text-xs leading-relaxed text-text-secondary">
            技能由 Aster 在任务中自行部署到技能目录，部署完成后点右上角刷新即可在此查看。
          </p>
        </div>
      ) : (
        <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
          {skills.map((skill) => (
            <SkillCard
              key={skill.name}
              skill={skill}
              removing={
                deleteMutation.isPending && deleteMutation.variables === skill.name
              }
              onView={() => setViewing(skill.name)}
              onRemove={() => {
                if (deleteMutation.isPending) return;
                deleteMutation.mutate(skill.name);
              }}
            />
          ))}
        </div>
      )}

      <SkillViewDialog
        name={viewing}
        open={viewing !== null}
        onOpenChange={(open) => {
          if (!open) setViewing(null);
        }}
      />
    </section>
  );
}
