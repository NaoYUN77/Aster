// Structured Chrome DevTools Protocol client over a single WebSocket in flat
// mode (browser-level socket + Target.attachToTarget sessionId). No external
// binaries; fetch and the WebSocket factory are injectable so unit tests run
// fully offline.

export type CdpPage = {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly webSocketDebuggerUrl: string;
};

export type AxElement = {
  readonly ref: string;
  readonly role: string;
  readonly name: string;
  readonly value: string | null;
  readonly x: number;
  readonly y: number;
};

export type ScreencastFrame = {
  readonly mimeType: string;
  readonly data: string;
  readonly width: number;
  readonly height: number;
  readonly timestamp: number;
};

export type ScreencastOptions = {
  /** Frame-rate cap; default 15 (watch) or 30 (interactive). */
  readonly maxFrameRate?: number;
  /** JPEG quality (1..100). Watch default 75; interactive 30fps default 62. */
  readonly quality?: number;
  /** Maximum encoded frame width in pixels; scaled dynamically per viewer. */
  readonly maxWidth?: number;
  /** Maximum encoded frame height in pixels. */
  readonly maxHeight?: number;
  readonly everyNthFrame?: number;
};

/** Minimal socket contract; the default factory adapts the Node 24 global WebSocket. */
export type WebSocketLike = {
  send(data: string): void;
  close(): void;
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((event?: unknown) => void) | null;
};

export type CdpClientOptions = {
  /** http(s) discovery base ("http://127.0.0.1:9222") or a ws(s) browser endpoint. */
  readonly endpoint: string;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: (url: string) => WebSocketLike;
  /** Screencast frames above this rate are still acked but never delivered. Default 15. */
  readonly maxFrameRate?: number;
};

export class CdpError extends Error {
  readonly method: string;
  readonly cdpCode: number | null;

  constructor(method: string, message: string, cdpCode: number | null = null) {
    super(`CDP ${method} failed: ${message}`);
    this.name = "CdpError";
    this.method = method;
    this.cdpCode = cdpCode;
  }
}

const WS_OPEN = 1;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;
const SCREENCAST_FORMAT = "jpeg";
const SCREENCAST_QUALITY = 75;

/**
 * In-page geometry collector run via Runtime.callFunctionOn: receives the
 * resolved target elements as arguments and returns a parallel array of
 * centers in document coordinates (DOM.getBoxModel semantics: scroll offsets
 * and iframe offsets are included) or null for elements without a layout box.
 */
const BATCH_CENTERS_FN = `function() {
  const out = [];
  for (let i = 0; i < arguments.length; i++) {
    const el = arguments[i];
    if (!el || el.nodeType !== 1 || typeof el.getClientRects !== "function"
        || el.getClientRects().length === 0) {
      out.push(null);
      continue;
    }
    const rect = el.getBoundingClientRect();
    let x = rect.left + rect.width / 2;
    let y = rect.top + rect.height / 2;
    let win = el.ownerDocument ? el.ownerDocument.defaultView : null;
    while (win) {
      x += win.scrollX || 0;
      y += win.scrollY || 0;
      const frame = win.frameElement;
      if (!frame) break;
      const frameRect = frame.getBoundingClientRect();
      x += frameRect.left + (frame.clientLeft || 0);
      y += frameRect.top + (frame.clientTop || 0);
      win = win.parent === win ? null : win.parent;
    }
    out.push({ x: x, y: y });
  }
  return out;
}`;

// AX roles worth a @eN ref: everything a user could plausibly click, type into
// or toggle. Static text is left out on purpose — snapshots stay compact.
const INTERACTIVE_ROLES = new Set([
  "button", "checkbox", "combobox", "link", "listbox", "menuitem",
  "menuitemcheckbox", "menuitemradio", "option", "radio", "searchbox",
  "slider", "spinbutton", "switch", "tab", "textbox", "treeitem",
]);

type PendingCall = {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
};

type AxNode = {
  readonly nodeId?: string;
  readonly ignored?: boolean;
  readonly role?: { readonly value?: unknown };
  readonly name?: { readonly value?: unknown };
  readonly value?: { readonly value?: unknown };
  readonly backendDOMNodeId?: number;
};

function defaultWebSocketFactory(url: string): WebSocketLike {
  const ctor = (globalThis as { WebSocket?: new (target: string) => unknown }).WebSocket;
  if (ctor === undefined) throw new Error("No global WebSocket implementation is available.");
  return new ctor(url) as WebSocketLike;
}

export class CdpBrowserClient {
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly maxFrameRate: number;

  private socket: WebSocketLike | null = null;
  private nextCommandId = 1;
  private readonly pendingCalls = new Map<number, PendingCall>();
  private readonly eventHandlers = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  private sessionId: string | null = null;
  private targetId: string | null = null;
  private url = "";
  private title = "";
  private viewportSize: { width: number; height: number } = { ...DEFAULT_VIEWPORT };

  private elementRefs = new Map<string, { x: number; y: number }>();
  private frameCallback: ((frame: ScreencastFrame) => void) | null = null;
  private activeMaxFrameRate: number;
  private activeScreencastOpts: Required<ScreencastOptions>;
  private lastDeliveredFrameAt = 0;

  constructor(opts: CdpClientOptions) {
    this.endpoint = opts.endpoint.trim().replace(/\/+$/, "");
    if (!this.endpoint) throw new Error("CDP endpoint must not be empty.");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.webSocketFactory = opts.webSocketFactory ?? defaultWebSocketFactory;
    this.maxFrameRate = opts.maxFrameRate ?? 15;
    this.activeMaxFrameRate = this.maxFrameRate;
    this.activeScreencastOpts = {
      maxFrameRate: this.maxFrameRate,
      quality: SCREENCAST_QUALITY,
      maxWidth: DEFAULT_VIEWPORT.width,
      maxHeight: DEFAULT_VIEWPORT.height,
      everyNthFrame: 1,
    };
  }

  /** Discovers (or creates) a page target, attaches a flat session and enables Page/Runtime. */
  async connect(): Promise<void> {
    if (this.socket !== null && this.socket.readyState === WS_OPEN) return;
    const browserSocketUrl = await this.browserSocketUrl();
    const socket = this.webSocketFactory(browserSocketUrl);
    this.bindSocket(socket);
    await this.waitForOpen(socket);
    this.socket = socket;

    try {
      const pages = await this.listPages();
      const page = pages[0] ?? (await this.createPage());
      this.targetId = page.id;
      const attached = await this.command<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId: page.id, flatten: true },
        "browser",
      );
      this.sessionId = attached.sessionId;
      await this.command("Target.setDiscoverTargets", { discover: true }, "browser");
      await this.command("Page.enable");
      await this.command("Runtime.enable");
      await this.refreshViewport();
      await this.refreshLocation();
    } catch (error) {
      // A half-connected socket must not report as connected; drop it fully.
      this.socket = null;
      this.sessionId = null;
      this.targetId = null;
      try {
        socket.close();
      } catch {
        // Ignore — the socket is already being abandoned.
      }
      throw error;
    }
  }

  /** Pages reported by the HTTP discovery endpoint. */
  async listPages(): Promise<CdpPage[]> {
    const targets = await this.fetchJson<unknown>(`${this.httpBase()}/json/list`);
    if (!Array.isArray(targets)) throw new Error("CDP /json/list returned an unexpected payload.");
    const pages: CdpPage[] = [];
    for (const target of targets) {
      if (typeof target !== "object" || target === null) continue;
      const record = target as Record<string, unknown>;
      if (record.type !== "page" || typeof record.id !== "string") continue;
      pages.push({
        id: record.id,
        url: typeof record.url === "string" ? record.url : "",
        title: typeof record.title === "string" ? record.title : "",
        webSocketDebuggerUrl: typeof record.webSocketDebuggerUrl === "string" ? record.webSocketDebuggerUrl : "",
      });
    }
    return pages;
  }

  async navigate(url: string): Promise<{ url: string; title: string }> {
    await this.command("Page.navigate", { url });
    await this.refreshLocation();
    if (this.frameCallback !== null) void this.pushSnapshotFrameIfStale(0);
    return { url: this.url, title: this.title };
  }

  async navigateBack(): Promise<{ url: string; title: string }> {
    const history = await this.command<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory");
    const prev = history.entries[history.currentIndex - 1];
    if (prev !== undefined) {
      await this.command("Page.navigateToHistoryEntry", { entryId: prev.id });
      await this.refreshLocation();
      if (this.frameCallback !== null) void this.pushSnapshotFrameIfStale(0);
    }
    return { url: this.url, title: this.title };
  }

  async navigateForward(): Promise<{ url: string; title: string }> {
    const history = await this.command<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory");
    const next = history.entries[history.currentIndex + 1];
    if (next !== undefined) {
      await this.command("Page.navigateToHistoryEntry", { entryId: next.id });
      await this.refreshLocation();
      if (this.frameCallback !== null) void this.pushSnapshotFrameIfStale(0);
    }
    return { url: this.url, title: this.title };
  }

  async reload(): Promise<{ url: string; title: string }> {
    await this.command("Page.reload", {});
    await this.refreshLocation();
    if (this.frameCallback !== null) void this.pushSnapshotFrameIfStale(0);
    return { url: this.url, title: this.title };
  }

  /** Resolves an element ref from the latest snapshot without dispatching a click. */
  resolveRef(ref: string): { x: number; y: number } | null {
    const center = this.elementRefs.get(ref);
    return center === undefined ? null : { x: center.x, y: center.y };
  }

  currentUrl(): string {
    return this.url;
  }

  currentTitle(): string {
    return this.title;
  }

  get viewport(): { width: number; height: number } {
    return { ...this.viewportSize };
  }

  isConnected(): boolean {
    return this.socket !== null && this.socket.readyState === WS_OPEN;
  }

  /**
   * AXTree + box-model pass assigning fresh @eN refs in tree order. Elements
   * without a layout box (display:none, off-DOM) are skipped. Refs reset on
   * every snapshot; click() resolves them through the latest map.
   *
   * Geometry is fetched in ONE round trip instead of serial DOM.getBoxModel
   * per element: every candidate backendNodeId is resolved to a remote object
   * (pipelined, not awaited one-by-one) and a single Runtime.callFunctionOn
   * computes getBoundingClientRect() + scroll offsets in-page. Any failure
   * falls back to the per-element DOM.getBoxModel path.
   */
  async snapshot(maxElements = 100): Promise<AxElement[]> {
    const tree = await this.command<{ nodes: AxNode[] }>("Accessibility.getFullAXTree");
    const candidates: { node: AxNode; role: string; backendNodeId: number }[] = [];
    for (const node of tree.nodes ?? []) {
      if (candidates.length >= maxElements) break;
      if (node.ignored) continue;
      const role = typeof node.role?.value === "string" ? node.role.value : "";
      if (!INTERACTIVE_ROLES.has(role)) continue;
      const backendNodeId = node.backendDOMNodeId;
      if (backendNodeId === undefined) continue;
      candidates.push({ node, role, backendNodeId });
    }

    const centers = await this.elementCenters(candidates.map((c) => c.backendNodeId));

    const elements: AxElement[] = [];
    const refs = new Map<string, { x: number; y: number }>();
    let counter = 0;
    for (let i = 0; i < candidates.length; i++) {
      const center = centers[i];
      if (center === null || center === undefined) continue;
      const { node, role } = candidates[i]!;
      const ref = `@e${++counter}`;
      refs.set(ref, center);
      const rawValue = node.value?.value;
      elements.push({
        ref,
        role,
        name: typeof node.name?.value === "string" ? node.name.value : "",
        value: rawValue === undefined || rawValue === null ? null : String(rawValue),
        x: center.x,
        y: center.y,
      });
    }
    this.elementRefs = refs;
    return elements;
  }

  async click(target: {
    ref?: string;
    x?: number;
    y?: number;
    button?: "left" | "right";
    clickCount?: number;
  }): Promise<void> {
    let x = target.x;
    let y = target.y;
    if (target.ref !== undefined) {
      const center = this.elementRefs.get(target.ref);
      if (center === undefined) throw new Error(`Unknown element reference ${target.ref}; take a fresh snapshot.`);
      x = center.x;
      y = center.y;
    }
    if (x === undefined || y === undefined) throw new Error("click requires an element ref or viewport coordinates.");
    const button = target.button ?? "left";
    const clickCount = target.clickCount ?? 1;
    await this.dispatchMouse("mousePressed", x, y, { button, clickCount });
    await this.dispatchMouse("mouseReleased", x, y, { button, clickCount });
  }

  /**
   * Bulk text entry: one Input.insertText per run of printable text, so plain
   * strings cost a single CDP call instead of 3 Input.dispatchKeyEvent per
   * character. Control characters still produce real key events — \n/\r press
   * Enter, \t presses Tab, \b/\x7f press Backspace — so mixed input keeps the
   * same behavior as typing it key by key.
   */
  async typeText(text: string): Promise<void> {
    if (!/[\x00-\x1f\x7f]/.test(text)) {
      await this.command("Input.insertText", { text });
      return;
    }
    let run = "";
    const flush = async (): Promise<void> => {
      if (run === "") return;
      const pending = run;
      run = "";
      await this.command("Input.insertText", { text: pending });
    };
    for (const ch of text) {
      if (ch === "\n" || ch === "\r") {
        await flush();
        await this.pressKey("Enter");
      } else if (ch === "\t") {
        await flush();
        await this.pressKey("Tab");
      } else if (ch === "\b" || ch === "\x7f") {
        await flush();
        await this.pressKey("Backspace");
      } else {
        run += ch;
      }
    }
    await flush();
  }

  /**
   * Dispatches a single character with realistic keyDown/char/keyUp for printable ASCII,
   * Enter for newlines, and Input.insertText fallback for non-ASCII/IME characters.
   */
  async typeChar(ch: string): Promise<void> {
    if (ch === "\n" || ch === "\r") {
      await this.pressKey("Enter");
      return;
    }
    if (ch === "\t") {
      await this.pressKey("Tab");
      return;
    }
    if (ch.length === 1 && ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) <= 0x7e) {
      const descriptor = keyDescriptor(ch);
      const params = {
        key: descriptor.key,
        code: descriptor.code,
        windowsVirtualKeyCode: descriptor.vk,
        nativeVirtualKeyCode: descriptor.vk,
        modifiers: 0,
      };
      await this.command("Input.dispatchKeyEvent", { type: "keyDown", text: ch, ...params });
      await this.command("Input.dispatchKeyEvent", { type: "char", text: ch, ...params });
      await this.command("Input.dispatchKeyEvent", { type: "keyUp", ...params });
      return;
    }
    await this.command("Input.insertText", { text: ch });
  }

  /**
   * Dispatches rawKeyDown (+char for bare printable keys) +keyUp. Supports
   * "Control+A"-style chords: "+"-separated modifier names (control/ctrl, shift,
   * alt/option, meta/cmd/command) fold into the CDP modifiers bitmask and the
   * last segment is the actual key.
   */
  async pressKey(key: string, code?: string): Promise<void> {
    const { key: main, modifiers } = parseKeyChord(key);
    const descriptor = keyDescriptor(main, code);
    const params = {
      key: descriptor.key,
      code: descriptor.code,
      windowsVirtualKeyCode: descriptor.vk,
      nativeVirtualKeyCode: descriptor.vk,
      modifiers,
    };
    await this.command("Input.dispatchKeyEvent", { type: "rawKeyDown", ...params });
    // Printable characters need a char event carrying the text for the page to see
    // input — but only without modifiers ("Control+A" must not insert an "a").
    if (descriptor.text !== undefined && modifiers === 0) {
      await this.command("Input.dispatchKeyEvent", { type: "char", text: descriptor.text, ...params });
    }
    await this.command("Input.dispatchKeyEvent", { type: "keyUp", ...params });
  }

  async scroll(deltaX: number, deltaY: number, x?: number, y?: number): Promise<void> {
    await this.command("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: x ?? Math.round(this.viewportSize.width / 2),
      y: y ?? Math.round(this.viewportSize.height / 2),
      deltaX,
      deltaY,
    });
  }

  async dispatchMouse(
    type: "mousePressed" | "mouseReleased" | "mouseMoved",
    x: number,
    y: number,
    opts?: { button?: string; clickCount?: number },
  ): Promise<void> {
    await this.command("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: opts?.button ?? "none",
      ...(opts?.clickCount === undefined ? {} : { clickCount: opts.clickCount }),
    });
  }

  async screenshot(opts?: {
    format?: "jpeg" | "png";
    quality?: number;
    fullPage?: boolean;
  }): Promise<{ mimeType: string; data: string; width: number; height: number }> {
    const format = opts?.format ?? "jpeg";
    const fullPage = opts?.fullPage ?? false;
    const result = await this.command<{ data: string }>("Page.captureScreenshot", {
      format,
      ...(format === "jpeg" ? { quality: opts?.quality ?? 70 } : {}),
      captureBeyondViewport: fullPage,
    });
    const metrics = await this.command<{
      cssContentSize?: { width: number; height: number };
      cssLayoutViewport?: { clientWidth: number; clientHeight: number };
    }>("Page.getLayoutMetrics").catch(() => null);
    const content = metrics?.cssContentSize;
    const layout = metrics?.cssLayoutViewport;
    const width = Math.round(fullPage ? content?.width ?? this.viewportSize.width : layout?.clientWidth ?? this.viewportSize.width);
    const height = Math.round(fullPage ? content?.height ?? this.viewportSize.height : layout?.clientHeight ?? this.viewportSize.height);
    return { mimeType: `image/${format}`, data: result.data, width, height };
  }

  /**
   * Starts Page.startScreencast. Every incoming frame is immediately acked BEFORE
   * async fan-out so Chromium's compositor pipeline never stalls waiting on viewers.
   */
  async startScreencast(
    onFrame: (frame: ScreencastFrame) => void,
    opts: ScreencastOptions = {},
  ): Promise<void> {
    this.frameCallback = onFrame;
    this.lastDeliveredFrameAt = 0;
    const maxWidth = Math.max(320, Math.min(1920, Math.round(opts.maxWidth ?? this.viewportSize.width ?? DEFAULT_VIEWPORT.width)));
    const maxHeight = Math.max(200, Math.min(1200, Math.round(opts.maxHeight ?? Math.round((maxWidth * this.viewportSize.height) / Math.max(1, this.viewportSize.width)))));
    this.activeMaxFrameRate = Math.max(1, Math.min(60, opts.maxFrameRate ?? this.maxFrameRate));
    this.activeScreencastOpts = {
      maxFrameRate: this.activeMaxFrameRate,
      quality: Math.max(20, Math.min(95, opts.quality ?? SCREENCAST_QUALITY)),
      maxWidth,
      maxHeight,
      everyNthFrame: opts.everyNthFrame ?? 1,
    };
    await this.command("Page.startScreencast", {
      format: SCREENCAST_FORMAT,
      quality: this.activeScreencastOpts.quality,
      maxWidth: this.activeScreencastOpts.maxWidth,
      maxHeight: this.activeScreencastOpts.maxHeight,
      everyNthFrame: this.activeScreencastOpts.everyNthFrame,
    });
    // Page.startScreencast only emits on compositor repaints — proactively capture
    // an initial JPEG frame so static pages render immediately instead of staying black.
    await this.pushSnapshotFrameIfStale(300);
  }

  /**
   * Captures a single JPEG frame via Page.captureScreenshot and delivers it to the
   * active screencast subscriber when no frame was produced within `minAgeMs`.
   */
  async pushSnapshotFrameIfStale(minAgeMs = 300): Promise<void> {
    const callback = this.frameCallback;
    if (callback === null || !this.isConnected()) return;
    const now = Date.now();
    if (minAgeMs > 0 && this.lastDeliveredFrameAt > 0 && now - this.lastDeliveredFrameAt <= minAgeMs) {
      return;
    }
    try {
      const shot = await this.screenshot({
        format: SCREENCAST_FORMAT,
        quality: this.activeScreencastOpts.quality,
      });
      if (typeof shot.data !== "string" || shot.data.length === 0) return;
      const deliveredAt = Date.now();
      if (minAgeMs > 0 && this.lastDeliveredFrameAt > 0 && deliveredAt - this.lastDeliveredFrameAt <= minAgeMs) {
        return;
      }
      if (this.frameCallback !== callback) return;
      this.lastDeliveredFrameAt = deliveredAt;
      callback({
        mimeType: shot.mimeType,
        data: shot.data,
        width: shot.width,
        height: shot.height,
        timestamp: deliveredAt,
      });
    } catch {
      // Best-effort initial frame; live screencast events will still flow on repaint.
    }
  }

  /** Reconfigures adaptive fps / quality / resolution while keeping the current subscriber. */
  async reconfigureScreencast(opts: ScreencastOptions): Promise<void> {
    const callback = this.frameCallback;
    if (callback === null || !this.isConnected()) return;
    const nextFps = Math.max(1, Math.min(60, opts.maxFrameRate ?? this.activeScreencastOpts.maxFrameRate));
    const nextQuality = Math.max(20, Math.min(95, opts.quality ?? this.activeScreencastOpts.quality));
    const nextMaxWidth = Math.max(320, Math.min(1920, Math.round(opts.maxWidth ?? this.activeScreencastOpts.maxWidth)));
    const nextMaxHeight = Math.max(200, Math.min(1200, Math.round(opts.maxHeight ?? Math.round((nextMaxWidth * this.viewportSize.height) / Math.max(1, this.viewportSize.width)))));
    const nextEveryNth = opts.everyNthFrame ?? this.activeScreencastOpts.everyNthFrame;

    const changed =
      nextFps !== this.activeScreencastOpts.maxFrameRate ||
      nextQuality !== this.activeScreencastOpts.quality ||
      nextMaxWidth !== this.activeScreencastOpts.maxWidth ||
      nextMaxHeight !== this.activeScreencastOpts.maxHeight ||
      nextEveryNth !== this.activeScreencastOpts.everyNthFrame;
    if (!changed) return;

    await this.startScreencast(callback, {
      maxFrameRate: nextFps,
      quality: nextQuality,
      maxWidth: nextMaxWidth,
      maxHeight: nextMaxHeight,
      everyNthFrame: nextEveryNth,
    });
  }

  async stopScreencast(): Promise<void> {
    this.frameCallback = null;
    await this.command("Page.stopScreencast").catch(() => {});
  }

  /** Wipes cookies, clears the current origin's site data and returns to a blank page. */
  async clearBrowserState(): Promise<void> {
    const origin = pageOrigin(this.url);
    await this.command("Network.clearBrowserCookies", {}, "browser");
    if (origin !== null) {
      await this.command("Storage.clearDataForOrigin", { origin, storageTypes: "all" });
    }
    await this.command("Page.navigate", { url: "about:blank" });
    this.url = "about:blank";
    this.title = "";
  }

  async evaluate(expression: string): Promise<unknown> {
    const result = await this.command<{
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails !== undefined) {
      throw new CdpError(
        "Runtime.evaluate",
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluation threw",
      );
    }
    return result.result?.value;
  }

  /** Opens a new tab/target via Target.createTarget; returns its targetId. */
  async createTarget(url = "about:blank"): Promise<string> {
    const created = await this.command<{ targetId: string }>("Target.createTarget", { url }, "browser");
    return created.targetId;
  }

  /** Moves the flat session onto another target (browser_tabs switch/new). */
  async attach(targetId: string): Promise<void> {
    const attached = await this.command<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
      "browser",
    );
    this.targetId = targetId;
    this.sessionId = attached.sessionId;
    await this.command("Page.enable");
    await this.command("Runtime.enable");
    await this.refreshViewport();
    await this.refreshLocation();
  }

  /** Closes a tab/target. Closing the attached target leaves the session detached — attach again. */
  async closeTarget(targetId: string): Promise<void> {
    await this.command("Target.closeTarget", { targetId }, "browser");
    if (this.targetId === targetId) this.sessionId = null;
  }

  /** Extra event hook (e.g. for tests); page/url tracking is already internal. */
  on(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    let set = this.eventHandlers.get(method);
    if (set === undefined) {
      set = new Set();
      this.eventHandlers.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    this.sessionId = null;
    this.targetId = null;
    this.frameCallback = null;
    for (const pending of this.pendingCalls.values()) {
      pending.reject(new CdpError(pending.method, "connection closed"));
    }
    this.pendingCalls.clear();
    try {
      socket?.close();
    } catch {
      // A dying socket must not fail shutdown.
    }
  }

  // ---- transport plumbing ----

  private httpBase(): string {
    let endpoint = this.endpoint;
    if (/^wss?:/i.test(endpoint)) endpoint = endpoint.replace(/^ws/i, "http");
    if (!/^https?:/i.test(endpoint)) endpoint = `http://${endpoint}`;
    return new URL(endpoint).origin;
  }

  private async browserSocketUrl(): Promise<string> {
    if (/^wss?:/i.test(this.endpoint)) return this.endpoint;
    const version = await this.fetchJson<{ webSocketDebuggerUrl?: string }>(`${this.httpBase()}/json/version`);
    if (typeof version.webSocketDebuggerUrl !== "string" || version.webSocketDebuggerUrl === "") {
      throw new Error("CDP /json/version did not report a webSocketDebuggerUrl.");
    }
    return version.webSocketDebuggerUrl;
  }

  private async createPage(): Promise<CdpPage> {
    const target = `${this.httpBase()}/json/new?about:blank`;
    // Chromium >= 111 only accepts PUT here; older builds need GET. Try PUT first.
    let created = await this.fetchJson<unknown>(target, { method: "PUT" }).catch(() => null);
    if (created === null) created = await this.fetchJson<unknown>(target);
    if (typeof created !== "object" || created === null || typeof (created as { id?: unknown }).id !== "string") {
      throw new Error("CDP /json/new did not return a page target.");
    }
    const record = created as Record<string, unknown>;
    return {
      id: record.id as string,
      url: typeof record.url === "string" ? record.url : "about:blank",
      title: typeof record.title === "string" ? record.title : "",
      webSocketDebuggerUrl: typeof record.webSocketDebuggerUrl === "string" ? record.webSocketDebuggerUrl : "",
    };
  }

  private async fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await this.fetchImpl(url, init);
    if (!response.ok) throw new Error(`CDP discovery ${url} failed with HTTP ${response.status}.`);
    return (await response.json()) as T;
  }

  private bindSocket(socket: WebSocketLike): void {
    socket.onmessage = (event) => this.onSocketMessage(event.data);
    socket.onclose = () => this.onSocketClosed();
    socket.onerror = () => {};
  }

  private waitForOpen(socket: WebSocketLike): Promise<void> {
    if (socket.readyState === WS_OPEN) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const previousClose = socket.onclose;
      socket.onopen = () => {
        settled = true;
        resolve();
      };
      socket.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new Error("CDP WebSocket connection failed."));
        }
      };
      socket.onclose = () => {
        if (!settled) {
          settled = true;
          reject(new Error("CDP WebSocket closed before it opened."));
          return;
        }
        previousClose?.();
      };
    });
  }

  private onSocketMessage(data: unknown): void {
    let text: string;
    if (typeof data === "string") {
      text = data;
    } else if (data instanceof ArrayBuffer) {
      text = Buffer.from(data).toString("utf8");
    } else if (ArrayBuffer.isView(data)) {
      text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
    } else if (typeof (data as { text?: unknown })?.text === "function") {
      void (data as { text: () => Promise<string> }).text().then((t) => this.onSocketMessage(t));
      return;
    } else {
      return;
    }
    let message: { id?: unknown; method?: unknown; params?: unknown; sessionId?: unknown; result?: unknown; error?: unknown };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const pending = this.pendingCalls.get(message.id);
      if (pending === undefined) return;
      this.pendingCalls.delete(message.id);
      const error = message.error as { message?: unknown; code?: unknown } | undefined;
      if (error !== undefined && error !== null) {
        pending.reject(new CdpError(
          pending.method,
          typeof error.message === "string" ? error.message : "unknown protocol error",
          typeof error.code === "number" ? error.code : null,
        ));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (typeof message.method === "string") {
      const params = (typeof message.params === "object" && message.params !== null
        ? message.params
        : {}) as Record<string, unknown>;
      this.trackEvent(message.method, params);
      const handlers = this.eventHandlers.get(message.method);
      if (handlers !== undefined) {
        for (const handler of handlers) {
          try {
            handler(params);
          } catch {
            // Listener failures never break protocol handling.
          }
        }
      }
    }
  }

  private trackEvent(method: string, params: Record<string, unknown>): void {
    if (method === "Page.frameNavigated") {
      const frame = params.frame as { url?: unknown; parentId?: unknown } | undefined;
      if (frame !== undefined && frame.parentId === undefined && typeof frame.url === "string") {
        this.url = frame.url;
      }
      return;
    }
    if (method === "Target.targetInfoChanged") {
      const info = params.targetInfo as { targetId?: unknown; url?: unknown; title?: unknown } | undefined;
      if (info !== undefined && info.targetId === this.targetId) {
        if (typeof info.url === "string") this.url = info.url;
        if (typeof info.title === "string") this.title = info.title;
      }
      return;
    }
    if (method === "Page.screencastFrame") {
      this.onScreencastFrame(params);
    }
  }

  private onScreencastFrame(params: Record<string, unknown>): void {
    const frameSessionId = params.sessionId;
    // Pipeline optimization (AC-27): ack IMMEDIATELY before frame extraction/delivery so
    // Chromium starts encoding the next frame without waiting on downstream consumers.
    void this.command("Page.screencastFrameAck", { sessionId: frameSessionId }).catch(() => {});
    const callback = this.frameCallback;
    if (callback === null) return;
    const now = Date.now();
    const minIntervalMs = 1000 / Math.max(1, this.activeMaxFrameRate);
    if (now - this.lastDeliveredFrameAt < minIntervalMs * 0.9) return;
    this.lastDeliveredFrameAt = now;
    const metadata = (typeof params.metadata === "object" && params.metadata !== null
      ? params.metadata
      : {}) as Record<string, unknown>;
    const frame: ScreencastFrame = {
      mimeType: `image/${SCREENCAST_FORMAT}`,
      data: typeof params.data === "string" ? params.data : "",
      width: typeof metadata.deviceWidth === "number" ? metadata.deviceWidth : this.viewportSize.width,
      height: typeof metadata.deviceHeight === "number" ? metadata.deviceHeight : this.viewportSize.height,
      timestamp: typeof metadata.timestamp === "number" ? Math.round(metadata.timestamp * 1000) : now,
    };
    // Deliver asynchronously after the ack write has already been dispatched on the socket.
    queueMicrotask(() => {
      if (this.frameCallback === callback) {
        callback(frame);
      }
    });
  }

  private onSocketClosed(): void {
    this.socket = null;
    this.sessionId = null;
    for (const pending of this.pendingCalls.values()) {
      pending.reject(new CdpError(pending.method, "connection closed"));
    }
    this.pendingCalls.clear();
  }

  private command<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    scope: "session" | "browser" = "session",
  ): Promise<T> {
    const socket = this.socket;
    if (socket === null || socket.readyState !== WS_OPEN) {
      return Promise.reject(new CdpError(method, "client is not connected"));
    }
    const id = this.nextCommandId++;
    const sessionId = scope === "session" ? this.sessionId : null;
    const payload = sessionId === null ? { id, method, params } : { id, method, params, sessionId };
    return new Promise<T>((resolve, reject) => {
      this.pendingCalls.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      try {
        socket.send(JSON.stringify(payload));
      } catch (error) {
        this.pendingCalls.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private async elementCenters(
    backendNodeIds: readonly number[],
  ): Promise<({ x: number; y: number } | null)[]> {
    if (backendNodeIds.length === 0) return [];
    let centers: ({ x: number; y: number } | null)[];
    try {
      centers = await this.batchElementCenters(backendNodeIds);
    } catch {
      centers = backendNodeIds.map(() => null);
    }
    // Elements the batched pass could not resolve still get the original
    // DOM.getBoxModel lookup — all requests are pipelined in parallel.
    const missing: number[] = [];
    for (let i = 0; i < centers.length; i++) {
      if (centers[i] === null) missing.push(i);
    }
    if (missing.length > 0) {
      const recovered = await Promise.all(
        missing.map((i) => this.elementCenter(backendNodeIds[i]!).catch(() => null)),
      );
      for (let j = 0; j < missing.length; j++) {
        const point = recovered[j];
        if (point !== null && point !== undefined) centers[missing[j]!] = point;
      }
    }
    return centers;
  }

  /**
   * One round trip for every target's center: backendNodeIds are resolved to
   * remote objects in parallel, then a single Runtime.callFunctionOn runs
   * getBoundingClientRect() in-page. Coordinates are returned in document
   * space (scroll + iframe offsets applied), matching DOM.getBoxModel quads.
   */
  private async batchElementCenters(
    backendNodeIds: readonly number[],
  ): Promise<({ x: number; y: number } | null)[]> {
    const objectGroup = `aster-snapshot-${this.snapshotGroupSeq++}`;
    try {
      const resolved = await Promise.all(
        backendNodeIds.map((backendNodeId) =>
          this.command<{ object?: { objectId?: unknown } }>("DOM.resolveNode", {
            backendNodeId,
            objectGroup,
          })
            .then((outcome) =>
              typeof outcome.object?.objectId === "string" ? outcome.object.objectId : null,
            )
            .catch(() => null),
        ),
      );
      const anchor = resolved.find((objectId) => objectId !== null);
      if (anchor === undefined) throw new Error("no snapshot target could be resolved");
      const response = await this.command<{
        result?: { value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>("Runtime.callFunctionOn", {
        objectId: anchor,
        functionDeclaration: BATCH_CENTERS_FN,
        arguments: resolved.map((objectId) =>
          objectId === null ? { value: null } : { objectId },
        ),
        returnByValue: true,
      });
      if (response.exceptionDetails !== undefined) {
        throw new CdpError(
          "Runtime.callFunctionOn",
          response.exceptionDetails.exception?.description
            ?? response.exceptionDetails.text
            ?? "evaluation threw",
        );
      }
      const value = response.result?.value;
      if (!Array.isArray(value) || value.length !== backendNodeIds.length) {
        throw new Error("batched rect collection returned an unexpected payload");
      }
      return value.map((entry): { x: number; y: number } | null => {
        if (typeof entry !== "object" || entry === null) return null;
        const point = entry as { x?: unknown; y?: unknown };
        if (typeof point.x !== "number" || typeof point.y !== "number") return null;
        return { x: point.x, y: point.y };
      });
    } finally {
      void this.command("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
    }
  }

  private snapshotGroupSeq = 1;

  private async elementCenter(backendNodeId: number): Promise<{ x: number; y: number } | null> {
    const { model } = await this.command<{ model: { border?: number[] } }>("DOM.getBoxModel", { backendNodeId });
    const border = model.border;
    if (border === undefined || border.length < 8) return null;
    const xs = [border[0], border[2], border[4], border[6]].filter((v): v is number => typeof v === "number");
    const ys = [border[1], border[3], border[5], border[7]].filter((v): v is number => typeof v === "number");
    if (xs.length !== 4 || ys.length !== 4) return null;
    const x = (Math.min(...xs) + Math.max(...xs)) / 2;
    const y = (Math.min(...ys) + Math.max(...ys)) / 2;
    return { x, y };
  }

  private async refreshViewport(): Promise<void> {
    const metrics = await this.command<{
      cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
    }>("Page.getLayoutMetrics").catch(() => null);
    const width = metrics?.cssLayoutViewport?.clientWidth;
    const height = metrics?.cssLayoutViewport?.clientHeight;
    if (typeof width === "number" && typeof height === "number" && width > 0 && height > 0) {
      this.viewportSize = { width, height };
    }
  }

  private async refreshLocation(): Promise<void> {
    const [href, title] = await Promise.all([
      this.evaluate("location.href").catch(() => null),
      this.evaluate("document.title").catch(() => null),
    ]);
    if (typeof href === "string") this.url = href;
    if (typeof title === "string") this.title = title;
  }
}

function pageOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

// CDP Input.dispatchKeyEvent modifiers bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8.
const MODIFIER_BITS: Record<string, number> = {
  alt: 1,
  option: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

// Named keys → CDP code + Windows virtual key code, keyed by lowercase name.
const NAMED_KEYS: Record<string, { key: string; code: string; vk: number }> = {
  enter: { key: "Enter", code: "Enter", vk: 13 },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  insert: { key: "Insert", code: "Insert", vk: 45 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
  space: { key: " ", code: "Space", vk: 32 },
  spacebar: { key: " ", code: "Space", vk: 32 },
  f1: { key: "F1", code: "F1", vk: 112 },
  f2: { key: "F2", code: "F2", vk: 113 },
  f3: { key: "F3", code: "F3", vk: 114 },
  f4: { key: "F4", code: "F4", vk: 115 },
  f5: { key: "F5", code: "F5", vk: 116 },
  f6: { key: "F6", code: "F6", vk: 117 },
  f7: { key: "F7", code: "F7", vk: 118 },
  f8: { key: "F8", code: "F8", vk: 119 },
  f9: { key: "F9", code: "F9", vk: 120 },
  f10: { key: "F10", code: "F10", vk: 121 },
  f11: { key: "F11", code: "F11", vk: 122 },
  f12: { key: "F12", code: "F12", vk: 123 },
};

/** Splits "Ctrl+Shift+T" into the main key and the CDP modifiers bitmask. */
function parseKeyChord(chord: string): { key: string; modifiers: number } {
  const pieces = chord.split("+");
  let main = pieces.pop() ?? chord;
  if (main === "") main = "+"; // the whole chord was a lone "+"
  let modifiers = 0;
  for (const piece of pieces) {
    modifiers |= MODIFIER_BITS[piece.trim().toLowerCase()] ?? 0;
  }
  return { key: main, modifiers };
}

type KeyDescriptor = { key: string; code: string; vk: number; text?: string };

/** Maps a key name or single character to the fields Input.dispatchKeyEvent needs. */
function keyDescriptor(main: string, codeOverride?: string): KeyDescriptor {
  if (main.length === 1) {
    const upper = main.toUpperCase();
    const code = codeOverride ?? (/[a-z]/i.test(main)
      ? `Key${upper}`
      : /[0-9]/.test(main)
        ? `Digit${main}`
        : "");
    return { key: main, code, vk: upper.charCodeAt(0), text: main };
  }
  const named = NAMED_KEYS[main.toLowerCase()];
  if (named !== undefined) {
    return { key: named.key, code: codeOverride ?? named.code, vk: named.vk };
  }
  return { key: main, code: codeOverride ?? "", vk: 0 };
}
