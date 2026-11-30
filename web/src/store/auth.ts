import { create } from "zustand";

/**
 * Spec 02: password login is gone — the server binds loopback behind the EasyTier private network and every
 * request is implicitly the owner. This store keeps its old shape so call sites stay stable, but
 * there is no token, no login page and no session expiry anymore: bootstrap always lands on
 * "authenticated" and login/logout/invalidate are inert legacy shims.
 */
export type AuthStatus = "loading" | "anonymous" | "authenticated";

type AuthState = {
  status: AuthStatus;
  token: string | null;
  ownerId: string | null;
  expiresAt: number | null;
  bootstrap: () => Promise<void>;
  login: (password: string) => Promise<void>;
  logout: () => Promise<void>;
  invalidate: () => Promise<void>;
};

export const useAuthStore = create<AuthState>((set) => ({
  status: "loading",
  token: null,
  ownerId: null,
  expiresAt: null,

  bootstrap: async () => {
    set({ status: "authenticated", token: null, ownerId: "owner", expiresAt: null });
  },

  login: async () => {
    set({ status: "authenticated", token: null, ownerId: "owner", expiresAt: null });
  },

  logout: async () => {
    /* 没有会话可以退出；保留这个 shim 只是为了让旧调用点不需要逐行改写。 */
  },

  invalidate: async () => {
    /* 服务端不再签发或吊销任何凭证。 */
  },
}));
