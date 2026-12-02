import { create } from "zustand";
import type { CredentialRequest } from "@/api/connectors";
import type { SecretInjectionRequestView } from "@/api/secrets";

/**
 * 当前待处理的凭据请求。
 *
 * - `pending`：旧版 mock `credential.request` 演示弹窗；
 * - `pendingInjection`：真实安全盲注（`secret.injection.requested` /
 *   `snapshot.pendingSecretInjections` 驱动），优先展示。
 *
 * 只在内存里保存请求元数据，绝不保存用户输入的明文；请求本身由服务端持有，
 * 页面刷新/重连后靠 snapshot.pendingSecretInjections 恢复弹窗。
 */
type CredentialState = {
  pending: CredentialRequest | null;
  pendingInjection: SecretInjectionRequestView | null;
  /** 已处理过的 requestId，避免服务端重复推送把弹窗重新打开。 */
  settled: Record<string, number>;
  setPending: (request: CredentialRequest) => void;
  setPendingInjection: (request: SecretInjectionRequestView) => void;
  /** 用服务端 pending 列表对齐本地弹窗（断线重连/刷新恢复）。 */
  syncPendingInjections: (requests: SecretInjectionRequestView[]) => void;
  clear: (requestId?: string) => void;
};

const SETTLED_TTL_MS = 10 * 60_000;
const SETTLED_MAX = 20;

function pruneSettled(settled: Record<string, number>): Record<string, number> {
  const cutoff = Date.now() - SETTLED_TTL_MS;
  const entries = Object.keys(settled)
    .filter((id) => settled[id]! >= cutoff)
    .map((id) => [id, settled[id]!] as const)
    .sort((left, right) => right[1] - left[1])
    .slice(0, SETTLED_MAX);
  const next: Record<string, number> = {};
  for (const [id, at] of entries) next[id] = at;
  return next;
}

export const useCredentialStore = create<CredentialState>((set, get) => ({
  pending: null,
  pendingInjection: null,
  settled: {},

  setPending: (request) => {
    if (get().settled[request.requestId]) return;
    set({ pending: request });
  },

  setPendingInjection: (request) => {
    if (get().settled[request.id]) return;
    // 同一请求的重复推送不替换对象，避免重置正在输入的弹窗。
    if (get().pendingInjection?.id === request.id) return;
    set({ pendingInjection: request });
  },

  syncPendingInjections: (requests) => {
    const { settled, pendingInjection } = get();
    const alive = requests.find((request) => !settled[request.id]);
    // 服务端列表里已不存在的请求视为已结束（其他端处理过或超时）。
    if (pendingInjection && !requests.some((request) => request.id === pendingInjection.id)) {
      set({ pendingInjection: null });
    }
    if (alive) {
      if (alive.id !== get().pendingInjection?.id) {
        set({ pendingInjection: alive });
      }
    } else if (!pendingInjection || !requests.some((r) => r.id === pendingInjection.id)) {
      set({ pendingInjection: null });
    }
  },

  clear: (requestId) => {
    const { pending, pendingInjection } = get();
    const target = requestId ?? pendingInjection?.id ?? pending?.requestId;
    if (!target) return;
    const settled = pruneSettled({ ...get().settled, [target]: Date.now() });
    set({
      settled,
      ...(pending?.requestId === target ? { pending: null } : {}),
      ...(pendingInjection?.id === target ? { pendingInjection: null } : {}),
    });
  },
}));
