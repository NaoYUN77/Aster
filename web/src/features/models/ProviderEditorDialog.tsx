import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  PlugZap,
  Plus,
  Trash2,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { toApiError } from "@/api/errors";
import {
  providerErrorText,
  type ConfiguredModel,
  type ProviderAuthInput,
  type ProviderCreateInput,
  type ProviderPreset,
  type ProviderRecordView,
  type ProviderTestResult,
  type ProviderUpdateInput,
  type SupportedApi,
} from "@/api/providers";
import { cn } from "@/lib/utils";
import {
  useCreateProvider,
  useProviderPresets,
  useProviderTest,
  useUpdateProvider,
} from "./use-providers";

export const SUPPORTED_API_LABEL: Record<SupportedApi, string> = {
  "openai-completions": "OpenAI 对话",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic",
  "google-generative-ai": "Gemini",
};

export const PRESET_CATEGORY_LABEL: Record<ProviderPreset["category"], string> = {
  official: "官方",
  gateway: "网关",
  local: "本地",
};

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;

/**
 * 后端编译期内置厂商 id（src/providers.ts PROVIDERS）：动态厂商与之同名会被
 * isProviderId 判为已注册 → 409 PROVIDER_ID_CONFLICT。预设 id 恰好是内置 id 时
 * 建议名加 -custom 后缀避开；最长 "moonshotai-cn" + "-custom" = 20 字符，仍合法。
 */
const RESERVED_PROVIDER_IDS = new Set([
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "xai",
  "mistral",
  "groq",
  "moonshotai",
  "moonshotai-cn",
  "minimax",
  "zai",
  "openrouter",
]);

// 导出供单元测试断言内置 id 的 -custom 后缀避让（ProviderEditorDialog.test.tsx）。
export function suggestProviderId(presetId: string): string {
  const cleaned = presetId
    .replace(/^custom-/, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 24);
  const base = PROVIDER_ID_PATTERN.test(cleaned) ? cleaned : "my-provider";
  return RESERVED_PROVIDER_IDS.has(base) ? `${base}-custom` : base;
}

export type ModelRow = {
  id: string;
  name: string;
  api: SupportedApi;
  contextWindow: string;
  maxTokens: string;
  /** 表格不展示的模型元数据：preset/catalog 模型保存时原样带回，否则被抹掉。 */
  reasoning?: ConfiguredModel["reasoning"];
  input?: ConfiguredModel["input"];
  cost?: ConfiguredModel["cost"];
  compat?: ConfiguredModel["compat"];
  origin?: ConfiguredModel["origin"];
};

type FormState = {
  id: string;
  label: string;
  baseUrl: string;
  defaultApi: SupportedApi;
  /** 表单可选的 API 协议集合（来自 preset.supportedApis 或编辑对象的推断）。 */
  supportedApis: SupportedApi[];
  authType: "api_key" | "none";
  authMode: "key" | "env";
  apiKey: string;
  envVar: string;
  /** 逐 API 的 baseUrl 覆盖；空串 = 不覆盖。 */
  apiBaseUrls: Partial<Record<SupportedApi, string>>;
  models: ModelRow[];
  catalogPath: string;
};

// 导出供单元测试直接做行 ↔ 契约模型转换的往返断言（ProviderEditorDialog.test.tsx）。
export function rowsFromModels(models: ConfiguredModel[]): ModelRow[] {
  return models.map((model) => ({
    id: model.id,
    name: model.name ?? "",
    api: model.api,
    contextWindow: String(model.contextWindow),
    maxTokens: String(model.maxTokens),
    ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
    ...(model.input !== undefined ? { input: model.input } : {}),
    ...(model.cost !== undefined ? { cost: model.cost } : {}),
    ...(model.compat !== undefined ? { compat: model.compat } : {}),
    ...(model.origin !== undefined ? { origin: model.origin } : {}),
  }));
}

/**
 * 行 → ConfiguredModel：可编辑字段从表单值解析，其余元数据透传；
 * 「添加模型」新建的行没有 origin，按手动录入标记为 manual。
 */
export function modelsFromRows(rows: ModelRow[]): {
  models: ConfiguredModel[];
  valid: boolean;
} {
  const models: ConfiguredModel[] = rows
    .filter((row) => row.id.trim() !== "")
    .map((row) => ({
      id: row.id.trim(),
      ...(row.name.trim() !== "" ? { name: row.name.trim() } : {}),
      api: row.api,
      contextWindow: Math.max(0, Number.parseInt(row.contextWindow, 10) || 0),
      maxTokens: Math.max(0, Number.parseInt(row.maxTokens, 10) || 0),
      ...(row.reasoning !== undefined ? { reasoning: row.reasoning } : {}),
      ...(row.input !== undefined ? { input: row.input } : {}),
      ...(row.cost !== undefined ? { cost: row.cost } : {}),
      ...(row.compat !== undefined ? { compat: row.compat } : {}),
      origin: row.origin ?? "manual",
    }));
  const valid = models.every((model) => model.contextWindow > 0 && model.maxTokens > 0);
  return { models, valid };
}

function formFromPreset(preset: ProviderPreset): FormState {
  return {
    id: suggestProviderId(preset.presetId),
    label: preset.label,
    baseUrl: preset.defaultBaseUrl,
    defaultApi: preset.defaultApi,
    supportedApis: preset.supportedApis.length > 0 ? preset.supportedApis : [preset.defaultApi],
    authType: preset.defaultAuthType,
    authMode: "key",
    apiKey: "",
    envVar: "",
    apiBaseUrls: {},
    models: rowsFromModels(preset.defaultModels),
    catalogPath: preset.supportsCatalogFetch ? (preset.defaultCatalogPath ?? "") : "",
  };
}

function formFromProvider(provider: ProviderRecordView): FormState {
  const apiList = [
    provider.defaultApi,
    ...provider.models.map((model) => model.api),
    ...(Object.keys(provider.apiBaseUrls ?? {}) as SupportedApi[]),
  ];
  return {
    id: provider.id,
    label: provider.label,
    baseUrl: provider.baseUrl,
    defaultApi: provider.defaultApi,
    supportedApis: [...new Set(apiList)],
    authType: provider.auth.type === "none" ? "none" : "api_key",
    authMode:
      provider.auth.type === "api_key" && provider.auth.mode === "env" ? "env" : "key",
    apiKey: "",
    envVar:
      provider.auth.type === "api_key" && provider.auth.mode === "env"
        ? provider.auth.envVar
        : "",
    apiBaseUrls: { ...(provider.apiBaseUrls ?? {}) },
    models: rowsFromModels(provider.models),
    catalogPath: provider.catalog?.path ?? "",
  };
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <span className="mb-1.5 block text-[11.5px] font-medium text-text-muted">{label}</span>
      {children}
      {hint && <p className="mt-1 text-[11px] leading-relaxed text-text-muted">{hint}</p>}
    </div>
  );
}

const inputClass = "h-9 rounded-lg border-border bg-shell text-xs";
const selectClass =
  "h-9 w-full min-w-0 rounded-lg border border-border bg-shell px-2.5 text-xs text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-50";

export function ProviderEditorDialog({
  open,
  onOpenChange,
  provider,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 传入已保存的动态厂商 = 编辑模式；null = 新建。 */
  provider: ProviderRecordView | null;
}) {
  const isEdit = provider !== null;
  const presetsQuery = useProviderPresets();
  const createMutation = useCreateProvider();
  const updateMutation = useUpdateProvider();
  const testMutation = useProviderTest();

  const [step, setStep] = useState<"preset" | "form">("preset");
  const [preset, setPreset] = useState<ProviderPreset | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // 每次打开重建表单；编辑模式直接进表单步，新建先选 preset。
  useEffect(() => {
    if (!open) return;
    setFormError(null);
    setTestResult(null);
    setTestError(null);
    setAdvancedOpen(false);
    testMutation.reset();
    if (provider) {
      setPreset(null);
      setForm(formFromProvider(provider));
      setStep("form");
    } else {
      setPreset(null);
      setForm(null);
      setStep("preset");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, provider]);

  const pickPreset = (next: ProviderPreset) => {
    setPreset(next);
    setForm(formFromPreset(next));
    setTestResult(null);
    setFormError(null);
    setStep("form");
  };

  const patch = (partial: Partial<FormState>) => {
    setForm((prev) => (prev ? { ...prev, ...partial } : prev));
    setFormError(null);
  };

  const patchModel = (index: number, partial: Partial<ModelRow>) => {
    setForm((prev) =>
      prev
        ? {
            ...prev,
            models: prev.models.map((row, i) => (i === index ? { ...row, ...partial } : row)),
          }
        : prev,
    );
  };

  /**
   * 组装 auth：
   * - "none" → {type:"none"}；
   * - env 模式 → envVar（空则视为未填写）；
   * - key 模式 → apiKey；编辑模式留空返回 "keep"（不修改已存密钥）。
   */
  const resolveAuth = ():
    | { auth: ProviderAuthInput | "keep"; valid: true }
    | { valid: false; message: string } => {
    if (!form) return { valid: false, message: "表单尚未就绪" };
    if (form.authType === "none") return { auth: { type: "none" }, valid: true };
    if (form.authMode === "env") {
      const envVar = form.envVar.trim();
      if (envVar === "") return { valid: false, message: "请填写环境变量名" };
      return { auth: { type: "api_key", envVar }, valid: true };
    }
    const apiKey = form.apiKey.trim();
    if (apiKey === "") {
      if (isEdit) return { auth: "keep", valid: true };
      return { valid: false, message: "请填写 API Key，或改用环境变量" };
    }
    return { auth: { type: "api_key", apiKey }, valid: true };
  };

  const parseModels = (): { models: ConfiguredModel[]; valid: boolean } => {
    if (!form) return { models: [], valid: true };
    return modelsFromRows(form.models);
  };

  const baseFieldsValid = (() => {
    if (!form) return false;
    if (form.label.trim() === "" || form.baseUrl.trim() === "") return false;
    if (!isEdit && !PROVIDER_ID_PATTERN.test(form.id.trim())) return false;
    return true;
  })();

  const runTest = () => {
    if (!form) return;
    const resolved = resolveAuth();
    setTestResult(null);
    setTestError(null);
    // 编辑模式且密钥留空：用服务端已存凭据测试（saved test）。
    if (resolved.valid && resolved.auth === "keep") {
      testMutation.mutate(
        { kind: "saved", providerId: provider!.id },
        {
          onSuccess: setTestResult,
          onError: (error) => {
            const apiError = toApiError(error);
            setTestError(providerErrorText(apiError.code, apiError.message));
          },
        },
      );
      return;
    }
    if (!resolved.valid || resolved.auth === "keep") {
      setTestError(resolved.valid ? "无法确定测试凭据" : resolved.message);
      return;
    }
    if (form.baseUrl.trim() === "") {
      setTestError("请先填写 Base URL");
      return;
    }
    const firstModel = form.models.find((row) => row.id.trim() !== "");
    testMutation.mutate(
      {
        kind: "draft",
        input: {
          baseUrl: form.baseUrl.trim(),
          defaultApi: form.defaultApi,
          auth: resolved.auth,
          ...(firstModel ? { testModelId: firstModel.id.trim() } : {}),
          ...(form.catalogPath.trim() !== "" ? { catalogPath: form.catalogPath.trim() } : {}),
        },
      },
      {
        onSuccess: setTestResult,
        onError: (error) => {
          const apiError = toApiError(error);
          setTestError(providerErrorText(apiError.code, apiError.message));
        },
      },
    );
  };

  const save = () => {
    if (!form) return;
    if (!baseFieldsValid) {
      setFormError("请检查厂商 ID、名称与 Base URL");
      return;
    }
    const resolved = resolveAuth();
    if (!resolved.valid) {
      setFormError(resolved.message);
      return;
    }
    const { models, valid: modelsValid } = parseModels();
    if (!modelsValid) {
      setFormError("模型条目需要合法的 contextWindow / maxTokens（正整数）");
      return;
    }
    const apiBaseUrls = Object.fromEntries(
      Object.entries(form.apiBaseUrls).filter(([, value]) => (value ?? "").trim() !== ""),
    ) as Partial<Record<SupportedApi, string>>;
    const shared = {
      label: form.label.trim(),
      baseUrl: form.baseUrl.trim(),
      defaultApi: form.defaultApi,
      ...(Object.keys(apiBaseUrls).length > 0 ? { apiBaseUrls } : {}),
      ...(form.catalogPath.trim() !== "" ? { catalog: { path: form.catalogPath.trim() } } : {}),
      models,
    };
    const onSuccess = () => onOpenChange(false);

    if (isEdit) {
      const patchBody: ProviderUpdateInput = {
        ...shared,
        ...(resolved.auth !== "keep" ? { auth: resolved.auth } : {}),
      };
      updateMutation.mutate({ id: provider.id, patch: patchBody }, { onSuccess });
    } else {
      if (resolved.auth === "keep") {
        setFormError("请填写 API Key，或改用环境变量");
        return;
      }
      const input: ProviderCreateInput = {
        id: form.id.trim(),
        presetId: preset?.presetId ?? null,
        auth: resolved.auth,
        ...shared,
      };
      createMutation.mutate(input, { onSuccess });
    }
  };

  const saving = createMutation.isPending || updateMutation.isPending;
  const presets = presetsQuery.data?.presets ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] w-[calc(100%-1.5rem)] max-w-lg flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-2xl">
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-5 py-3.5">
          {!isEdit && step === "form" && (
            <button
              type="button"
              onClick={() => setStep("preset")}
              className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-text-muted transition-colors hover:text-foreground"
              aria-label="返回选择厂商预设"
            >
              <ArrowLeft className="size-3.5" />
            </button>
          )}
          <div className="min-w-0">
            <DialogTitle className="text-sm font-semibold tracking-tight">
              {isEdit ? `编辑厂商 · ${provider.label}` : "添加模型厂商"}
            </DialogTitle>
            <DialogDescription className="mt-0.5 text-[11px] text-text-muted">
              {step === "preset"
                ? "从预设开始，保存前可以先做连通性测试"
                : isEdit
                  ? "修改后即时生效；密钥留空则不修改"
                  : `基于预设「${preset?.label ?? "自定义"}」`}
            </DialogDescription>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
          {step === "preset" ? (
            presetsQuery.isPending ? (
              <div className="flex items-center justify-center py-10 text-text-muted">
                <Spinner className="size-4" />
              </div>
            ) : presetsQuery.isError ? (
              <p className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                预设列表加载失败：{toApiError(presetsQuery.error).message}
              </p>
            ) : (
              <div className="grid gap-2.5 sm:grid-cols-2">
                {presets.map((item) => (
                  <button
                    key={item.presetId}
                    type="button"
                    onClick={() => pickPreset(item)}
                    className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border bg-shell px-3.5 py-3 text-left transition-colors hover:border-ring/60 hover:bg-selected/60"
                  >
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-foreground">
                        {item.label}
                      </span>
                      <span className="shrink-0 rounded-full border border-hairline bg-card px-2 py-0.5 text-[10.5px] text-text-muted">
                        {PRESET_CATEGORY_LABEL[item.category]}
                      </span>
                    </div>
                    <span className="truncate font-mono text-[11px] text-text-muted">
                      {item.defaultBaseUrl || "自定义地址"}
                    </span>
                    <span className="text-[10.5px] text-text-muted">
                      {SUPPORTED_API_LABEL[item.defaultApi]}
                      {item.defaultModels.length > 0
                        ? ` · 内置 ${item.defaultModels.length} 个模型`
                        : ""}
                      {item.defaultAuthType === "none" ? " · 免 Key" : ""}
                    </span>
                  </button>
                ))}
              </div>
            )
          ) : form ? (
            <div className="space-y-4">
              <div className="grid gap-3.5 sm:grid-cols-2">
                {!isEdit && (
                  <Field label="厂商 ID" hint="小写字母/数字/短横线，最长 24 位，创建后不可改">
                    <Input
                      value={form.id}
                      onChange={(event) => patch({ id: event.target.value })}
                      className={cn(inputClass, "font-mono")}
                      placeholder="my-provider"
                      aria-invalid={!PROVIDER_ID_PATTERN.test(form.id.trim())}
                    />
                  </Field>
                )}
                <Field label="显示名称">
                  <Input
                    value={form.label}
                    onChange={(event) => patch({ label: event.target.value })}
                    className={inputClass}
                    placeholder="我的厂商"
                  />
                </Field>
                <Field label="Base URL">
                  <Input
                    value={form.baseUrl}
                    onChange={(event) => patch({ baseUrl: event.target.value })}
                    className={cn(inputClass, "font-mono")}
                    placeholder="https://api.example.com"
                  />
                </Field>
                <Field label="默认协议">
                  <select
                    value={form.defaultApi}
                    onChange={(event) =>
                      patch({ defaultApi: event.target.value as SupportedApi })
                    }
                    className={selectClass}
                  >
                    {form.supportedApis.map((api) => (
                      <option key={api} value={api}>
                        {SUPPORTED_API_LABEL[api]}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>

              <div className="rounded-xl border border-hairline bg-shell p-3.5">
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11.5px] font-medium text-text-muted">认证方式</span>
                  <div className="inline-flex items-center rounded-full border border-border bg-card p-0.5">
                    {(
                      [
                        { id: "api_key", label: "API Key" },
                        { id: "none", label: "免 Key" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => patch({ authType: opt.id })}
                        className={cn(
                          "h-6.5 rounded-full px-2.5 text-[11px] font-medium transition-colors",
                          form.authType === opt.id
                            ? "bg-primary text-primary-foreground"
                            : "text-text-muted hover:text-foreground",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {form.authType === "api_key" ? (
                  <div className="space-y-2.5">
                    <div className="inline-flex items-center rounded-full border border-border bg-card p-0.5">
                      {(
                        [
                          { id: "key", label: "粘贴 Key" },
                          { id: "env", label: "环境变量" },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => patch({ authMode: opt.id })}
                          className={cn(
                            "h-6.5 rounded-full px-2.5 text-[11px] font-medium transition-colors",
                            form.authMode === opt.id
                              ? "bg-primary text-primary-foreground"
                              : "text-text-muted hover:text-foreground",
                          )}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    {form.authMode === "key" ? (
                      <Input
                        type="password"
                        autoComplete="off"
                        value={form.apiKey}
                        onChange={(event) => patch({ apiKey: event.target.value })}
                        className={cn(inputClass, "font-mono")}
                        placeholder={isEdit ? "留空则不修改密钥" : "sk-..."}
                      />
                    ) : (
                      <Input
                        value={form.envVar}
                        onChange={(event) => patch({ envVar: event.target.value })}
                        className={cn(inputClass, "font-mono")}
                        placeholder="OPENAI_API_KEY"
                      />
                    )}
                    <p className="text-[11px] leading-relaxed text-text-muted">
                      {form.authMode === "env"
                        ? "服务端从该环境变量读取密钥，密钥不经过本页面。"
                        : isEdit
                          ? "密钥只保存在服务端；留空表示沿用已保存的密钥。"
                          : "密钥只保存在服务端，页面上只显示掩码。"}
                    </p>
                  </div>
                ) : (
                  <p className="text-[11px] leading-relaxed text-text-muted">
                    无需凭据（本地服务或网关已托管鉴权）。
                  </p>
                )}
              </div>

              <div className="rounded-xl border border-hairline bg-shell p-3.5">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <span className="text-[11.5px] font-medium text-text-muted">
                    模型列表（{form.models.filter((row) => row.id.trim() !== "").length}）
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 rounded-full border-border bg-card px-2.5 text-[11px]"
                    onClick={() =>
                      patch({
                        models: [
                          ...form.models,
                          {
                            id: "",
                            name: "",
                            api: form.defaultApi,
                            contextWindow: "128000",
                            maxTokens: "8192",
                          },
                        ],
                      })
                    }
                  >
                    <Plus className="size-3" />
                    添加模型
                  </Button>
                </div>
                {form.models.length === 0 ? (
                  <p className="text-[11px] text-text-muted">
                    暂无模型，可点击「添加模型」手动填写，或保存后用「刷新模型」从远端目录拉取。
                  </p>
                ) : (
                  <div className="space-y-2">
                    {form.models.map((row, index) => (
                      <div
                        key={index}
                        className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-1.5 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,0.8fr)_minmax(0,0.8fr)_auto]"
                      >
                        <Input
                          value={row.id}
                          onChange={(event) => patchModel(index, { id: event.target.value })}
                          className={cn(inputClass, "h-8 font-mono")}
                          placeholder="模型 ID *"
                          aria-label="模型 ID"
                        />
                        <Input
                          value={row.name}
                          onChange={(event) => patchModel(index, { name: event.target.value })}
                          className={cn(inputClass, "h-8")}
                          placeholder="显示名"
                          aria-label="模型显示名"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            patch({ models: form.models.filter((_, i) => i !== index) })
                          }
                          className="flex size-8 items-center justify-center rounded-lg border border-border bg-card text-text-muted transition-colors hover:text-destructive sm:order-last"
                          aria-label="删除该模型"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                        <select
                          value={row.api}
                          onChange={(event) =>
                            patchModel(index, { api: event.target.value as SupportedApi })
                          }
                          className={cn(selectClass, "h-8")}
                          aria-label="模型协议"
                        >
                          {(Object.keys(SUPPORTED_API_LABEL) as SupportedApi[]).map((api) => (
                            <option key={api} value={api}>
                              {SUPPORTED_API_LABEL[api]}
                            </option>
                          ))}
                        </select>
                        <Input
                          value={row.contextWindow}
                          onChange={(event) =>
                            patchModel(index, { contextWindow: event.target.value })
                          }
                          className={cn(inputClass, "h-8 font-mono")}
                          placeholder="上下文"
                          inputMode="numeric"
                          aria-label="上下文窗口"
                        />
                        <Input
                          value={row.maxTokens}
                          onChange={(event) =>
                            patchModel(index, { maxTokens: event.target.value })
                          }
                          className={cn(inputClass, "h-8 font-mono")}
                          placeholder="最大输出"
                          inputMode="numeric"
                          aria-label="最大输出 tokens"
                        />
                      </div>
                    ))}
                    <p className="text-[10.5px] text-text-muted">
                      每行：模型 ID · 显示名 · 协议 · 上下文窗口 · 最大输出 tokens。
                    </p>
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-hairline bg-shell">
                <button
                  type="button"
                  onClick={() => setAdvancedOpen((value) => !value)}
                  className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-[11.5px] font-medium text-text-muted transition-colors hover:text-foreground"
                  aria-expanded={advancedOpen}
                >
                  高级：按协议覆盖 Base URL / 目录路径
                  <ChevronDown
                    className={cn("size-3.5 transition-transform", advancedOpen && "rotate-180")}
                  />
                </button>
                {advancedOpen && (
                  <div className="space-y-3 border-t border-hairline px-3.5 py-3">
                    {form.supportedApis.map((api) => (
                      <Field key={api} label={`${SUPPORTED_API_LABEL[api]} Base URL（可选）`}>
                        <Input
                          value={form.apiBaseUrls[api] ?? ""}
                          onChange={(event) =>
                            patch({
                              apiBaseUrls: { ...form.apiBaseUrls, [api]: event.target.value },
                            })
                          }
                          className={cn(inputClass, "font-mono")}
                          placeholder={form.baseUrl || "与默认 Base URL 相同"}
                        />
                      </Field>
                    ))}
                    <Field
                      label="模型目录路径（catalog.path，可选）"
                      hint="「刷新模型」从该远端目录拉取模型列表，例如 /v1/models"
                    >
                      <Input
                        value={form.catalogPath}
                        onChange={(event) => patch({ catalogPath: event.target.value })}
                        className={cn(inputClass, "font-mono")}
                        placeholder="/v1/models"
                      />
                    </Field>
                  </div>
                )}
              </div>

              {(testResult || testError) && (
                <div
                  className={cn(
                    "flex items-start gap-2 rounded-xl border px-3 py-2 text-xs",
                    testResult?.ok
                      ? "border-online/30 bg-online/10 text-online"
                      : "border-attention-border bg-attention-bg text-attention",
                  )}
                >
                  {testResult?.ok ? (
                    <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
                  ) : (
                    <XCircle className="mt-0.5 size-3.5 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 break-words">
                    {testResult?.ok
                      ? `连接成功 · ${testResult.latencyMs} ms${
                          testResult.discoveredModels !== undefined
                            ? ` · 发现 ${testResult.discoveredModels} 个模型`
                            : ""
                        }`
                      : (testError ??
                        `连接失败${testResult ? ` · ${testResult.latencyMs} ms` : ""}${
                          testResult?.errorCode ? `（${testResult.errorCode}）` : ""
                        }${testResult?.message ? `：${testResult.message}` : ""}`)}
                  </span>
                </div>
              )}

              {formError && (
                <p className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {formError}
                </p>
              )}
            </div>
          ) : null}
        </div>

        {step === "form" && form && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-hairline px-5 py-3.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 rounded-full border-border bg-shell px-3 text-xs"
              onClick={runTest}
              disabled={saving || testMutation.isPending || form.baseUrl.trim() === ""}
            >
              {testMutation.isPending ? (
                <Spinner className="size-3.5" />
              ) : (
                <PlugZap className="size-3.5" />
              )}
              测试连接
            </Button>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 rounded-full px-3 text-xs"
                onClick={() => onOpenChange(false)}
                disabled={saving}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-8 rounded-full px-4 text-xs"
                onClick={save}
                disabled={saving || !baseFieldsValid}
              >
                {saving ? <Spinner className="size-3.5" /> : null}
                {isEdit ? "保存修改" : "添加厂商"}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
