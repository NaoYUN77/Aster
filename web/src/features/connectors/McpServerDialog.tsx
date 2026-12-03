import { useEffect, useMemo, useState } from "react";
import { CircleCheck, CircleX, Plus, Trash2, Zap } from "lucide-react";
import type { McpServerInput, McpServerSummary } from "@/api/mcp";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  useImportMcpServers,
  useSaveMcpServer,
  useTestMcpServer,
} from "./use-mcp";

type Mode = "form" | "json";

type PairRow = { key: string; value: string };

function pairsToRecord(rows: PairRow[]): Record<string, string> | undefined {
  const record: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key !== "") record[key] = row.value;
  }
  return Object.keys(record).length > 0 ? record : undefined;
}

function recordToPairs(record: Record<string, string> | undefined): PairRow[] {
  return Object.entries(record ?? {}).map(([key, value]) => ({ key, value }));
}

function PairEditor({
  rows,
  onChange,
  keyPlaceholder,
  valuePlaceholder,
}: {
  rows: PairRow[];
  onChange: (rows: PairRow[]) => void;
  keyPlaceholder: string;
  valuePlaceholder: string;
}) {
  return (
    <div className="space-y-1.5">
      {rows.map((row, index) => (
        <div key={index} className="flex items-center gap-1.5">
          <Input
            value={row.key}
            placeholder={keyPlaceholder}
            className="h-8 flex-1 font-mono text-xs"
            onChange={(event) => {
              const next = rows.slice();
              next[index] = { ...row, key: event.target.value };
              onChange(next);
            }}
          />
          <Input
            value={row.value}
            placeholder={valuePlaceholder}
            className="h-8 flex-1 font-mono text-xs"
            onChange={(event) => {
              const next = rows.slice();
              next[index] = { ...row, value: event.target.value };
              onChange(next);
            }}
          />
          <button
            type="button"
            aria-label="删除该行"
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-destructive/10 hover:text-destructive"
            onClick={() => onChange(rows.filter((_, i) => i !== index))}
          >
            <Trash2 className="size-3.5" />
          </button>
        </div>
      ))}
      <button
        type="button"
        className="inline-flex h-7 items-center gap-1 rounded-full border border-border px-2.5 text-[11.5px] font-medium text-text-secondary transition-colors hover:bg-selected hover:text-foreground"
        onClick={() => onChange([...rows, { key: "", value: "" }])}
      >
        <Plus className="size-3" />
        添加一行
      </button>
    </div>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-text-secondary">{label}</span>
      {children}
    </label>
  );
}

export function McpServerDialog({
  open,
  onOpenChange,
  editing,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null = 新建；传入 server 则预填并走 PATCH。 */
  editing: McpServerSummary | null;
}) {
  const isEdit = editing !== null;
  const [mode, setMode] = useState<Mode>("form");
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [headers, setHeaders] = useState<PairRow[]>([]);
  const [envPairs, setEnvPairs] = useState<PairRow[]>([]);
  const [oauthEnabled, setOauthEnabled] = useState(false);
  const [rawJson, setRawJson] = useState("");

  const saveMutation = useSaveMcpServer();
  const importMutation = useImportMcpServers();
  const testMutation = useTestMcpServer();

  useEffect(() => {
    if (!open) return;
    setMode("form");
    testMutation.reset();
    if (editing) {
      setName(editing.name);
      setTransport(editing.transport);
      setUrl(editing.url ?? "");
      setCommand(editing.command ?? "");
      setArgsText((editing.args ?? []).join(" "));
      setHeaders(recordToPairs(editing.headers));
      setEnvPairs((editing.envKeys ?? []).map((key) => ({ key, value: "" })));
      setOauthEnabled(editing.hasOAuth);
    } else {
      setName("");
      setTransport("http");
      setUrl("");
      setCommand("");
      setArgsText("");
      setHeaders([]);
      setEnvPairs([]);
      setOauthEnabled(false);
      setRawJson("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing]);

  const input = useMemo((): McpServerInput | null => {
    const trimmedName = name.trim();
    if (trimmedName === "") return null;
    const args = argsText
      .split(/\s+/)
      .map((item) => item.trim())
      .filter((item) => item !== "");
    const base: McpServerInput = { name: trimmedName, transport };
    if (transport === "http") {
      const trimmedUrl = url.trim();
      if (trimmedUrl === "") return null;
      base.url = trimmedUrl;
      const record = pairsToRecord(headers);
      if (record) base.headers = record;
      if (oauthEnabled) base.oauth = {};
    } else {
      const trimmedCommand = command.trim();
      if (trimmedCommand === "") return null;
      base.command = trimmedCommand;
      if (args.length > 0) base.args = args;
      const record = pairsToRecord(envPairs);
      if (record) base.env = record;
    }
    return base;
  }, [name, transport, url, command, argsText, headers, envPairs, oauthEnabled]);

  const handleTest = () => {
    if (!input || testMutation.isPending) return;
    testMutation.mutate(input);
  };

  const handleSave = () => {
    if (!input || saveMutation.isPending) return;
    saveMutation.mutate(
      { originalName: editing?.name ?? null, input, isEdit },
      { onSuccess: () => onOpenChange(false) },
    );
  };

  const handleImport = () => {
    const raw = rawJson.trim();
    if (raw === "" || importMutation.isPending) return;
    importMutation.mutate(raw, { onSuccess: () => onOpenChange(false) });
  };

  const testResult = testMutation.data ?? null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogTitle className="text-sm font-semibold">
          {isEdit ? `编辑 ${editing.name}` : "添加 MCP 服务"}
        </DialogTitle>
        <DialogDescription className="sr-only">
          配置 HTTP 或 STDIO MCP 服务，保存后立即热重载生效
        </DialogDescription>

        {!isEdit && (
          <div className="mt-3 inline-flex items-center rounded-full border border-border bg-shell p-1">
            {(["form", "json"] as const).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setMode(value)}
                className={cn(
                  "inline-flex h-7 items-center rounded-full px-3 text-xs font-medium transition-colors",
                  mode === value
                    ? "bg-primary text-primary-foreground"
                    : "text-text-secondary hover:text-foreground",
                )}
              >
                {value === "form" ? "表单配置" : "JSON 粘贴导入"}
              </button>
            ))}
          </div>
        )}

        {mode === "json" && !isEdit ? (
          <div className="mt-4 space-y-3">
            <textarea
              value={rawJson}
              onChange={(event) => setRawJson(event.target.value)}
              placeholder='{"mcpServers": {"name": {"type": "http", "url": "https://…"}}}'
              rows={10}
              className="w-full resize-y rounded-xl border border-border bg-shell px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground outline-none placeholder:text-text-muted focus:border-primary/60"
            />
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 rounded-full px-4 text-xs"
                onClick={() => onOpenChange(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-8 rounded-full px-4 text-xs"
                disabled={rawJson.trim() === "" || importMutation.isPending}
                onClick={handleImport}
              >
                导入并生效
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-3.5">
            <div className="grid grid-cols-2 gap-3">
              <Field label="名称">
                <Input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="my-server"
                  className="h-9 font-mono text-xs"
                />
              </Field>
              <Field label="协议">
                <div className="inline-flex w-full items-center rounded-full border border-border bg-shell p-1">
                  {(["http", "stdio"] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setTransport(value)}
                      className={cn(
                        "inline-flex h-7 flex-1 items-center justify-center rounded-full text-xs font-medium transition-colors",
                        transport === value
                          ? "bg-primary text-primary-foreground"
                          : "text-text-secondary hover:text-foreground",
                      )}
                    >
                      {value === "http" ? "HTTP 远程端点" : "STDIO 本地命令"}
                    </button>
                  ))}
                </div>
              </Field>
            </div>

            {transport === "http" ? (
              <>
                <Field label="URL">
                  <Input
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://example.com/mcp"
                    className="h-9 font-mono text-xs"
                  />
                </Field>
                <Field label="Headers（可选）">
                  <PairEditor
                    rows={headers}
                    onChange={setHeaders}
                    keyPlaceholder="Header 名"
                    valuePlaceholder="值"
                  />
                </Field>
                <label className="flex items-center gap-2 text-xs text-text-secondary">
                  <input
                    type="checkbox"
                    checked={oauthEnabled}
                    onChange={(event) => setOauthEnabled(event.target.checked)}
                    className="size-3.5 accent-primary"
                  />
                  该服务需要 OAuth 两步授权
                </label>
              </>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="命令">
                    <Input
                      value={command}
                      onChange={(event) => setCommand(event.target.value)}
                      placeholder="npx"
                      className="h-9 font-mono text-xs"
                    />
                  </Field>
                  <Field label="参数（空格分隔）">
                    <Input
                      value={argsText}
                      onChange={(event) => setArgsText(event.target.value)}
                      placeholder="-y @scope/mcp-server"
                      className="h-9 font-mono text-xs"
                    />
                  </Field>
                </div>
                <Field label="环境变量（可选，值留空则继承服务端已配置值）">
                  <PairEditor
                    rows={envPairs}
                    onChange={setEnvPairs}
                    keyPlaceholder="变量名"
                    valuePlaceholder="值"
                  />
                </Field>
              </>
            )}

            {testResult && (
              <div
                className={cn(
                  "flex items-start gap-2 rounded-xl border px-3 py-2 text-xs",
                  testResult.ok
                    ? "border-online/40 bg-online/10 text-online"
                    : "border-destructive/40 bg-destructive/10 text-destructive",
                )}
              >
                {testResult.ok ? (
                  <CircleCheck className="mt-0.5 size-3.5 shrink-0" />
                ) : (
                  <CircleX className="mt-0.5 size-3.5 shrink-0" />
                )}
                <span className="min-w-0 flex-1 break-all">
                  {testResult.ok
                    ? `连通正常 · ${testResult.latencyMs}ms${
                        testResult.toolCount !== undefined
                          ? ` · ${testResult.toolCount} 个工具`
                          : ""
                      }`
                    : (testResult.message ?? "连通性探测失败")}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 border-t border-hairline pt-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 rounded-full px-3.5 text-xs"
                disabled={!input || testMutation.isPending}
                onClick={handleTest}
              >
                <Zap className="size-3" />
                {testMutation.isPending ? "探测中…" : "测试连通"}
              </Button>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 rounded-full px-4 text-xs"
                  onClick={() => onOpenChange(false)}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 rounded-full px-4 text-xs"
                  disabled={!input || saveMutation.isPending}
                  onClick={handleSave}
                >
                  {saveMutation.isPending ? "保存中…" : "保存并生效"}
                </Button>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
