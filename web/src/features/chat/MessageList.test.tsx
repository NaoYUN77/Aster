/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P0 回归测试：
 * 1. 验证 MessageList 在 isLoading: true → false、isError: true → false、空列表、有消息、
 *    浏览器活跃态之间切换时，Hooks 调用顺序与数量严格一致（杜绝 React Error #310 黑屏）；
 * 2. 验证 ErrorBoundary 捕获子树渲染异常并渲染清晰的中文恢复界面。
 */
import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DisplayMessage } from "./use-display-messages";
import { ErrorBoundary } from "@/app/ErrorBoundary";
import { useBrowserStore } from "@/store/browser";
import { useChatStore } from "@/store/chat";
import { useCredentialStore } from "@/store/credential";

const hookCalls: string[] = [];

vi.mock("react", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  const wrapHook = (name: string, fn: any) =>
    (...args: any[]) => {
      hookCalls.push(name);
      return fn(...args);
    };
  const wrapped = {
    useState: wrapHook("useState", orig.useState),
    useRef: wrapHook("useRef", orig.useRef),
    useMemo: wrapHook("useMemo", orig.useMemo),
    useEffect: wrapHook("useEffect", orig.useEffect),
    useSyncExternalStore: (sub: any, getSnapshot: any) => {
      hookCalls.push("useSyncExternalStore");
      return orig.useSyncExternalStore(sub, getSnapshot, getSnapshot);
    },
  };
  return {
    ...orig,
    ...wrapped,
    default: {
      ...(orig.default as object),
      ...wrapped,
    },
  };
});

vi.mock("zustand", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  return {
    ...orig,
    create: (initializer: any) => {
      const store = orig.create(initializer);
      const hook = (selector?: (s: any) => any) => {
        hookCalls.push("useStore");
        return selector ? selector(store.getState()) : store.getState();
      };
      return Object.assign(hook, store);
    },
  };
});

import { MessageList } from "./MessageList";

const BASE_PROPS = {
  messages: [] as DisplayMessage[],
  isLoading: false,
  isError: false,
  errorMessage: null as string | null,
  onRetryLoad: () => {},
  hasMore: false,
  isFetchingEarlier: false,
  onLoadEarlier: () => {},
  activeStatus: null as "queued" | "running" | null,
  sseState: "open" as const,
  onRetryMessage: () => {},
};

const SAMPLE_MSG: DisplayMessage = {
  id: "msg_1",
  role: "assistant",
  text: "你好，已连接成功。",
  createdAt: Date.now(),
  status: "complete",
  requestId: "req_1",
  clientMessageId: null,
  model: null,
  errorCode: null,
  errorMessage: null,
  tool: null,
  local: false,
  steer: false,
};

function renderWithHooks(props: Partial<typeof BASE_PROPS>) {
  hookCalls.length = 0;
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <MessageList {...BASE_PROPS} {...props} />
    </MemoryRouter>,
  );
  return { html, hooks: [...hookCalls] };
}

describe("MessageList Hooks 一致性回归（防 React Error #310 黑屏）", () => {
  beforeEach(() => {
    useBrowserStore.setState({
      status: {
        configured: true,
        connected: false,
        running: false,
        mode: "idle",
        url: "",
        title: "",
        viewport: { width: 1280, height: 800 },
        activeSubagentId: null,
        steps: [],
        pendingHandoff: null,
        updatedAt: Date.now(),
      },
      statusLoaded: true,
      pendingHandoff: null,
      windowOpen: false,
      stripExpanded: false,
    });
    useCredentialStore.setState({ pending: null, pendingInjection: null, settled: {} });
    useChatStore.setState({ liveStream: null, liveStreamStartedAt: null });
  });

  it("isLoading=true 切换到 isLoading=false（空列表/错误态/有消息）时顶层 Hooks 顺序完全稳定", () => {
    // 仅比较 MessageList 自身顶层前 10 个 Hooks（子组件渲染会额外增加后续 hooks）。
    const loading = renderWithHooks({ isLoading: true });
    const empty = renderWithHooks({ isLoading: false, messages: [] });
    const errored = renderWithHooks({ isLoading: false, isError: true, errorMessage: "网络超时" });
    const populated = renderWithHooks({ isLoading: false, messages: [SAMPLE_MSG] });

    // loading 与 errored 无子业务组件，直接拥有 MessageList 自身的完整 Hook 签名。
    expect(loading.hooks).toEqual(errored.hooks);
    expect(empty.hooks.slice(0, loading.hooks.length)).toEqual(loading.hooks);
    expect(populated.hooks.slice(0, loading.hooks.length)).toEqual(loading.hooks);
    expect(empty.html).toContain("有什么可以帮你");
    expect(populated.html).toContain("你好，已连接成功。");
    // 浏览器未运行时，对话界面完全干净，不显示任何浏览器条。
    expect(populated.html).not.toContain('data-browser-docked-strip="true"');
  });

  it("Agent 启动浏览器（running=true）时即使尚无聊天消息也渲染内联浏览器小窗", () => {
    useBrowserStore.setState({
      status: {
        configured: true,
        connected: true,
        running: true,
        mode: "agent_running",
        url: "https://example.com",
        title: "Example",
        viewport: { width: 1280, height: 800 },
        activeSubagentId: "sub_1",
        steps: [],
        pendingHandoff: null,
        updatedAt: Date.now(),
      },
      stripExpanded: true,
    });

    const { html } = renderWithHooks({ isLoading: false, messages: [] });
    expect(html).toContain('data-browser-dock-pinned="true"');
    expect(html).toContain('data-browser-docked-strip="true"');
    expect(html).toContain("example.com");
    // 浏览器小窗必须吸附在滚动消息区之外，避免长历史自动吸底时被滚出视口
    expect(html.indexOf('data-browser-dock-pinned="true"')).toBeLessThan(
      html.indexOf("overflow-y-auto"),
    );
  });

  it("LiveStreamSlot 内部订阅 store：无 liveStream props 也渲染流式卡片", () => {
    // P0-4 回归：MessageList 顶层不再接收 liveStream prop，流式状态由叶子组件
    // LiveStreamSlot 自行订阅 useChatStore，历史消息区流式期间零重渲。
    useChatStore.setState({
      liveStream: {
        running: true,
        text: "流式回复正在生成…",
        thinking: "",
        model: "DeepSeek R1",
        tools: [],
        compacting: false,
      },
      liveStreamStartedAt: Date.now() - 1200,
    });

    const { html } = renderWithHooks({ isLoading: false, messages: [SAMPLE_MSG] });
    expect(html).toContain('data-live-stream="true"');
    expect(html).toContain("流式回复正在生成…");
    expect(html).toContain("DeepSeek R1");
  });

  it("liveStream 存在但非 running 时不再渲染 TypingIndicator", () => {
    useChatStore.setState({
      liveStream: {
        running: false,
        text: "已同步的流内容",
        thinking: "",
        tools: [],
        compacting: false,
      },
      liveStreamStartedAt: Date.now() - 500,
    });
    const { html } = renderWithHooks({
      isLoading: false,
      messages: [SAMPLE_MSG],
      activeStatus: "running",
    });
    expect(html).toContain("已同步的流内容");
    expect(html).not.toContain("Piko 正在思考");
  });
});

describe("ErrorBoundary 渲染兜底", () => {
  it("getDerivedStateFromError 捕获异常后展示中文错误提示与重新加载按钮", () => {
    const boundary = new ErrorBoundary({ children: <div>ok</div> });
    boundary.state = ErrorBoundary.getDerivedStateFromError(new Error("Minified React error #310"));
    const html = renderToStaticMarkup(<>{boundary.render()}</>);
    expect(html).toContain('data-error-boundary="true"');
    expect(html).toContain("界面遇到了意外错误");
    expect(html).toContain("重新加载");
    expect(html).toContain("Minified React error #310");
  });
});
