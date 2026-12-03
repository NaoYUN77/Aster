import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { bool, int, num, obj, opt, str, union, lit } from "@earendil-works/pi-schema";
import type { GovernedTool } from "../tools.js";
import type { SecretInjectionVault } from "../secrets/injection-vault.js";
import { assertSafeBrowserUrl } from "./security.js";
import {
  humanizedMoveAndClick,
  humanizedScroll,
  humanizedTypeText,
  type HumanizeConfig,
  type Point,
} from "./humanize.js";
import type { BrowserHandoffService } from "./handoff-service.js";
import type { BrowserLease, BrowserSessionManager } from "./session-manager.js";
import type { BrowserHandoffKind } from "./types.js";

/** Every browser_* tool name; also the allowlist the sub-agent spawn flow advertises. */
export const BROWSER_TOOL_NAMES = [
  "browser_navigate",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_press_key",
  "browser_scroll",
  "browser_wait",
  "browser_tabs",
  "browser_screenshot",
  "browser_request_human_help",
] as const;

const BROWSER_GOVERNANCE = {
  source: { kind: "builtin" as const, extension: "browser" },
  trust: "trusted" as const,
  authz: "write" as const,
};

const READ_GOVERNANCE = { ...BROWSER_GOVERNANCE, authz: "read" as const };

const SECRET_MASK = "••••••";
const SECRET_HANDLE_PATTERN = /\{\{secret:[a-zA-Z0-9_-]+:[a-zA-Z0-9_.-]+\}\}/g;
const SECRET_HANDLE_ANY = /\{\{secret:[a-zA-Z0-9_-]+:[a-zA-Z0-9_.-]+\}\}/;
const MAX_WAIT_MS = 30_000;

/** Handles in model-facing text are masked; resolved plaintext never leaves the tool boundary. */
function maskHandles(text: string): string {
  return text.replace(SECRET_HANDLE_PATTERN, SECRET_MASK);
}

export type BrowserToolDeps = {
  readonly sessions: BrowserSessionManager;
  readonly handoffs: BrowserHandoffService;
  readonly vault: SecretInjectionVault;
  /** Owner of this tool bundle, normally the sub-agent run id (`sub_...`). */
  readonly subagentId: string;
  /** Exclusive lease acquired by the spawn flow; tools drive `lease.client` only. */
  readonly lease: BrowserLease;
  /** Humanized mouse/keyboard/scroll cadence (default true; set false in tests for instant speed). */
  readonly humanize?: boolean | HumanizeConfig;
};

type Client = NonNullable<BrowserLease["client"]>;

function success(payload: unknown, details: Record<string, string | number | boolean | null> = {}): ToolExecutionResult {
  const text = JSON.stringify(payload, null, 2);
  return {
    output: [{ type: "text", text: text.length > 24_000 ? `${text.slice(0, 24_000)}\n…[truncated]` : text }],
    ...(Object.keys(details).length === 0 ? {} : { details }),
  };
}

function failure(error: unknown, fallbackCode = "BROWSER_TOOL_FAILED"): ToolExecutionResult {
  const code = typeof (error as { code?: unknown })?.code === "string"
    ? String((error as { code?: unknown }).code)
    : fallbackCode;
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    output: [{ type: "text", text: `${code}: ${message}` }],
    details: { code },
    diagnostics: [{ severity: "error", code, message }],
  };
}

/** AxElement compact line: `@eN <role> "name" (x,y)` plus an editable value when present. */
function snapshotLine(element: {
  readonly ref: string; readonly role: string; readonly name: string;
  readonly value: string | null; readonly x: number; readonly y: number;
}): string {
  const value = element.value == null || element.value === "" ? "" : ` value=${JSON.stringify(element.value)}`;
  return `${element.ref} ${element.role} ${JSON.stringify(element.name)} (${element.x},${element.y})${value}`;
}

/**
 * Structured browser tools for the exclusive-lease browser sub-agent. `deps.lease` is acquired by
 * the spawn flow for the run; these tools never touch the session manager's queue themselves.
 * Step summaries are pushed into the session step timeline with secrets masked to `••••••`.
 */
export function createBrowserTools(deps: BrowserToolDeps): GovernedTool[] {
  if (deps.lease.client === null) {
    throw new Error("browser_* tools require a connected CDP client; the lease has none");
  }
  const client: Client = deps.lease.client;
  const humanizeConfig: HumanizeConfig = typeof deps.humanize === "boolean"
    ? { enabled: deps.humanize }
    : deps.humanize ?? { enabled: true };
  let cursorPos: Point = {
    x: Math.round((client.viewport?.width ?? 1280) / 2),
    y: Math.round((client.viewport?.height ?? 800) / 2),
  };
  const emitCursor = (cursor: Parameters<BrowserSessionManager["emitCursor"]>[0]) => {
    try {
      deps.sessions.emitCursor?.(cursor);
    } catch {
      // Telemetry is best-effort.
    }
  };

  /** Resolves an element ref or raw coordinates and performs humanized move+click when supported. */
  const performClick = async (target: {
    ref?: string;
    x?: number;
    y?: number;
    clickCount?: number;
    label?: string;
  }): Promise<void> => {
    let dest: Point | null = null;
    if (target.ref !== undefined) {
      dest = typeof client.resolveRef === "function" ? client.resolveRef(target.ref) : null;
      if (dest === null) {
        // Fallback for bare test stubs without resolveRef: delegate straight to client.click.
        await client.click({ ref: target.ref, clickCount: target.clickCount ?? 1 });
        return;
      }
    } else if (target.x !== undefined && target.y !== undefined) {
      dest = { x: target.x, y: target.y };
    }
    if (dest === null) {
      throw Object.assign(new Error("browser_click needs either ref or x/y coordinates"), { code: "INVALID_REQUEST" });
    }
    if (typeof client.dispatchMouse === "function") {
      cursorPos = await humanizedMoveAndClick(client, cursorPos, dest, {
        clickCount: target.clickCount ?? 1,
        ...(target.label === undefined ? {} : { label: target.label }),
        config: humanizeConfig,
        onCursor: emitCursor,
      });
    } else {
      await client.click({ x: dest.x, y: dest.y, clickCount: target.clickCount ?? 1 });
      cursorPos = dest;
    }
  };

  const pushStep = (tool: string, summary: string): string | undefined => {
    try {
      const pushed: unknown = deps.sessions.pushStep({
        tool,
        // Step summaries reach the SSE status stream: mask handles and scrub known plaintexts.
        summary: deps.vault.scrubSecrets(summary),
        status: "running",
      });
      if (typeof pushed === "string") return pushed;
      if (pushed !== null && typeof pushed === "object") {
        const id = (pushed as { id?: unknown }).id;
        if (typeof id === "string") return id;
      }
    } catch {
      // Step reporting is observability, never a reason to fail the tool call.
    }
    return undefined;
  };

  const finishStep = (id: string | undefined, status: "done" | "failed" | "waiting_human", startedAt: number): void => {
    if (id === undefined) return;
    try {
      deps.sessions.updateStep(id, { status, durationMs: Math.max(0, Date.now() - startedAt) });
    } catch {
      // Same rule: the step stream is best-effort.
    }
  };

  /**
   * Last-mile leak guard: page state can reflect an injected value back (a filled input's `value`
   * in a snapshot, a URL query echoing a token, an error message quoting a field). Every text the
   * model reads passes through the vault scrubber — handles are masked separately by maskHandles.
   */
  const scrubResult = (result: ToolExecutionResult): ToolExecutionResult => ({
    ...result,
    output: result.output?.map((item) =>
      item.type === "text" ? { ...item, text: deps.vault.scrubSecrets(item.text) } : item),
    ...(result.structuredOutput === undefined ? {} : {
      structuredOutput: JSON.parse(deps.vault.scrubSecrets(JSON.stringify(result.structuredOutput))),
    }),
    ...(result.diagnostics === undefined ? {} : {
      diagnostics: result.diagnostics.map((diagnostic) => ({
        ...diagnostic,
        message: deps.vault.scrubSecrets(diagnostic.message),
      })),
    }),
  });

  const run = async <T>(tool: string, summary: string, fn: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> => {
    const startedAt = Date.now();
    const stepId = pushStep(tool, maskHandles(summary));
    try {
      const result = await fn();
      finishStep(stepId, result.isError === true ? "failed" : "done", startedAt);
      return scrubResult(result);
    } catch (error) {
      finishStep(stepId, "failed", startedAt);
      return scrubResult(failure(error));
    }
  };

  const navigate = defineTool({
    name: "browser_navigate",
    description:
      "Navigate the managed browser to an http(s) URL. SSRF-guarded: loopback, private, link-local "
      + "and non-web schemes are rejected. Returns the final URL and page title.",
    parameters: obj({
      url: str({ minLength: 1, maxLength: 4096, description: "Absolute http(s) URL to open" }),
    }),
    replay: "unsafe",
    execute: async (args) => run("browser_navigate", `navigate ${args.url}`, async () => {
      const target = assertSafeBrowserUrl(args.url);
      await client.navigate(target.toString());
      void deps.sessions.refreshFrame?.(0);
      return success({ url: client.currentUrl(), title: client.currentTitle() });
    }),
  });

  const snapshot = defineTool({
    name: "browser_snapshot",
    description:
      "Capture the page's interactive elements as a compact numbered view (@e1..@eN with role, name "
      + "and center coordinates). Take a fresh snapshot after every navigation or DOM change.",
    parameters: obj({
      maxElements: opt(int({ minimum: 1, maximum: 500, description: "Maximum elements to include (default 100)" })),
    }),
    replay: "safe",
    execute: async (args) => run("browser_snapshot", "snapshot page", async () => {
      const elements = await client.snapshot(args.maxElements ?? 100);
      const lines = elements.map((element) => snapshotLine(element));
      return {
        output: [{
          type: "text" as const,
          text: [
            `url: ${client.currentUrl()}`,
            `title: ${client.currentTitle()}`,
            `elements: ${elements.length}`,
            ...lines,
          ].join("\n").slice(0, 32_000),
        }],
        details: { elements: elements.length },
      };
    }),
  });

  const click = defineTool({
    name: "browser_click",
    description: "Click an element by @eN ref or raw viewport coordinates.",
    parameters: obj({
      ref: opt(str({ minLength: 2, maxLength: 16, description: "Element ref from browser_snapshot, such as @e3" })),
      x: opt(num({ description: "Viewport x coordinate (used when ref is omitted)" })),
      y: opt(num({ description: "Viewport y coordinate (used when ref is omitted)" })),
      doubleClick: opt(bool({ description: "Emit a double click instead of a single click" })),
    }),
    replay: "unsafe",
    execute: async (args) => run("browser_click", `click ${args.ref ?? `(${args.x ?? "?"},${args.y ?? "?"})`}`, async () => {
      if (args.ref === undefined && (args.x === undefined || args.y === undefined)) {
        return failure(Object.assign(new Error("browser_click needs either ref or x/y coordinates"), { code: "INVALID_REQUEST" }));
      }
      await performClick({
        ...(args.ref === undefined ? {} : { ref: args.ref }),
        ...(args.x === undefined ? {} : { x: args.x }),
        ...(args.y === undefined ? {} : { y: args.y }),
        clickCount: args.doubleClick === true ? 2 : 1,
        label: args.ref === undefined ? "点击中" : `${args.ref} 点击中`,
      });
      return success({ clicked: args.ref ?? { x: args.x ?? 0, y: args.y ?? 0 } });
    }),
  });

  const type = defineTool({
    name: "browser_type",
    description:
      "Click an element (optional ref) and type text into the focused field. Supports blind secret "
      + "handles {{secret:<id>:<field>}} from request_secret_injection/list_available_secrets: each "
      + "handle is resolved server-side only when the live page hostname matches the secret's allowed "
      + "domains, and is masked to •••••• in all outputs. clear=true empties the field first; "
      + "submit=true presses Enter after typing.",
    parameters: obj({
      ref: opt(str({ minLength: 2, maxLength: 16, description: "Element ref to focus before typing" })),
      text: str({ maxLength: 10_000, description: "Text to type; may embed {{secret:id:field}} handles" }),
      clear: opt(bool({ description: "Select-all + delete the current value before typing" })),
      submit: opt(bool({ description: "Press Enter after typing" })),
    }),
    replay: "unsafe",
    execute: async (args) => run("browser_type", `type ${maskHandles(args.text).slice(0, 60)}${args.ref === undefined ? "" : ` into ${args.ref}`}`, async () => {
      let resolvedText = args.text;
      if (SECRET_HANDLE_ANY.test(resolvedText)) {
        let targetHost: string;
        try {
          targetHost = new URL(client.currentUrl()).hostname;
        } catch {
          return failure(Object.assign(new Error("Cannot determine the current page host for secret injection"), { code: "SECRET_DOMAIN_MISMATCH" }));
        }
        try {
          // Domain binding is enforced inside the vault (exact + dot-boundary subdomain match);
          // resolved plaintext stays local to this call and is wiped before returning.
          resolvedText = deps.vault.resolveHandlesInText(resolvedText, { targetHost, usage: "browser" }).resolved;
        } catch (error) {
          return failure(error, "SECRET_DOMAIN_MISMATCH");
        }
      }
      const typedLength = resolvedText.length;
      const hasSecret = SECRET_HANDLE_ANY.test(args.text);
      try {
        if (args.ref !== undefined) {
          await performClick({
            ref: args.ref,
            clickCount: 1,
            label: hasSecret ? "安全盲填中" : `${args.ref} 输入中`,
          });
        }
        if (args.clear === true) {
          await client.pressKey("Control+A");
          await client.pressKey("Backspace");
        }
        if (resolvedText !== "") {
          await humanizedTypeText(client, resolvedText, {
            position: cursorPos,
            label: hasSecret ? "安全盲填中" : "输入中",
            config: humanizeConfig,
            onCursor: emitCursor,
          });
        }
        if (args.submit === true) {
          await client.pressKey("Enter");
        }
      } finally {
        // Wipe the resolved plaintext copy before returning; only the masked text is reported.
        resolvedText = "";
      }
      return success({
        typed: maskHandles(args.text),
        characters: typedLength,
        submitted: args.submit === true,
      });
    }),
  });

  const pressKey = defineTool({
    name: "browser_press_key",
    description: "Press a key or key chord (Enter, Tab, Escape, Control+A, ...) on the focused element.",
    parameters: obj({
      key: str({ minLength: 1, maxLength: 64, description: "Key name or chord, e.g. Enter or Control+A" }),
      code: opt(str({ maxLength: 64, description: "Optional physical key code, e.g. KeyA" })),
    }),
    replay: "unsafe",
    execute: async (args) => run("browser_press_key", `key ${args.key}`, async () => {
      await client.pressKey(args.key, args.code === undefined ? undefined : args.code);
      return success({ key: args.key });
    }),
  });

  const scroll = defineTool({
    name: "browser_scroll",
    description: "Scroll the page by deltaY (positive = down) and optional deltaX (positive = right).",
    parameters: obj({
      deltaY: num({ description: "Vertical scroll delta in pixels; positive scrolls down" }),
      deltaX: opt(num({ description: "Horizontal scroll delta in pixels; positive scrolls right" })),
    }),
    replay: "unsafe",
    execute: async (args) => run("browser_scroll", `scroll dy=${args.deltaY}${args.deltaX === undefined ? "" : ` dx=${args.deltaX}`}`, async () => {
      await humanizedScroll(client, args.deltaX ?? 0, args.deltaY, {
        x: cursorPos.x,
        y: cursorPos.y,
        label: "滚动中",
        config: humanizeConfig,
        onCursor: emitCursor,
      });
      return success({ deltaY: args.deltaY, deltaX: args.deltaX ?? 0 });
    }),
  });

  const wait = defineTool({
    name: "browser_wait",
    description: "Wait up to 30 seconds for the page to settle (loads, async renders, timers).",
    parameters: obj({
      ms: num({ minimum: 0, maximum: MAX_WAIT_MS, description: "Milliseconds to wait (max 30000)" }),
    }),
    replay: "safe",
    execute: async (args, _api, ctx) => run("browser_wait", `wait ${args.ms}ms`, async () => {
      const ms = Math.min(Math.max(0, args.ms), MAX_WAIT_MS);
      await new Promise<void>((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          ctx.abortSignal?.removeEventListener("abort", onAbort);
          resolveWait();
        }, ms);
        timer.unref?.();
        const onAbort = () => {
          clearTimeout(timer);
          rejectWait(ctx.abortSignal?.reason ?? new Error("Aborted"));
        };
        ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });
      });
      return success({ waitedMs: ms });
    }),
  });

  const tabs = defineTool({
    name: "browser_tabs",
    description: "List, switch, open or close browser tabs. Actions: list | switch | new | close.",
    parameters: obj({
      action: union([lit("list"), lit("switch"), lit("new"), lit("close")], { description: "Tab action" }),
      index: opt(int({ minimum: 0, description: "Tab index for switch/close" })),
      url: opt(str({ maxLength: 4096, description: "URL for action=new" })),
    }),
    replay: "unsafe",
    execute: async (args) => run("browser_tabs", `tabs ${args.action}`, async () => {
      const tabbed = client as Client & {
        listPages?: () => Promise<readonly { id?: string; url: string; title: string }[]>;
        createTarget?: (url?: string) => Promise<string>;
        attach?: (targetId: string) => Promise<void>;
        closeTarget?: (targetId: string) => Promise<void>;
      };
      if (args.action === "new") {
        if (tabbed.createTarget === undefined) {
          return failure(Object.assign(new Error("This CDP client cannot open new tabs"), { code: "TABS_UNSUPPORTED" }));
        }
        const url = args.url === undefined ? "about:blank" : assertSafeBrowserUrl(args.url).toString();
        const id = await tabbed.createTarget(url);
        await tabbed.attach?.(id);
        return success({ opened: id, url });
      }
      const pages = tabbed.listPages === undefined ? [] : await tabbed.listPages();
      if (args.action === "list") {
        return success(pages.length === 0
          ? { tabs: [{ index: 0, url: client.currentUrl(), title: client.currentTitle(), active: true }] }
          : { tabs: pages.map((page, index) => ({ index, ...page })) });
      }
      const index = args.index ?? 0;
      const target = pages[index] as { id?: string } | undefined;
      if (target?.id === undefined) {
        return failure(Object.assign(new Error(`No tab at index ${index}`), { code: "TAB_NOT_FOUND" }));
      }
      if (args.action === "switch") {
        if (tabbed.attach === undefined) {
          return failure(Object.assign(new Error("This CDP client cannot switch tabs"), { code: "TABS_UNSUPPORTED" }));
        }
        await tabbed.attach(target.id);
        return success({ switched: index });
      }
      if (tabbed.closeTarget === undefined) {
        return failure(Object.assign(new Error("This CDP client cannot close tabs"), { code: "TABS_UNSUPPORTED" }));
      }
      await tabbed.closeTarget(target.id);
      return success({ closed: index });
    }),
  });

  const screenshot = defineTool({
    name: "browser_screenshot",
    description: "Capture the current viewport (or the full page) as a JPEG image for visual inspection.",
    parameters: obj({
      fullPage: opt(bool({ description: "Capture the full scrollable page instead of the viewport" })),
    }),
    replay: "safe",
    execute: async (args) => run("browser_screenshot", `screenshot${args.fullPage === true ? " (full page)" : ""}`, async () => {
      const shot = await client.screenshot({
        format: "jpeg",
        quality: 70,
        ...(args.fullPage === undefined ? {} : { fullPage: args.fullPage }),
      });
      return {
        output: [{ type: "image" as const, mimeType: shot.mimeType, data: shot.data }],
        details: { mimeType: shot.mimeType },
      };
    }),
  });

  const requestHumanHelp = defineTool({
    name: "browser_request_human_help",
    description:
      "Pause and hand control to the human owner for QR-code logins, SMS/email verification codes, "
      + "CAPTCHAs or any challenge you must never solve yourself. Broadcasts a handoff card with the "
      + "latest screenshot, suspends your timeout, then returns {action, code?}: 'continue' resumes, "
      + "'submit_code' carries the entered code, 'abort' stops the task.",
    parameters: obj({
      kind: union(
        [lit("qr_scan"), lit("verification_code"), lit("captcha_interactive"), lit("manual_login")],
        { description: "Handoff kind shown to the owner" },
      ),
      title: str({ minLength: 1, maxLength: 200, description: "Short title for the handoff card" }),
      message: str({ minLength: 1, maxLength: 2000, description: "What the owner should do" }),
      codeHint: opt(str({ maxLength: 200, description: "Hint for the expected code format, e.g. '6-digit SMS code'" })),
    }),
    replay: "unsafe",
    execute: async (args) => {
      const startedAt = Date.now();
      const stepId = pushStep("browser_request_human_help", `${args.title} (waiting for human)`);
      if (stepId !== undefined) {
        try {
          deps.sessions.updateStep(stepId, { status: "waiting_human" });
        } catch {
          // Step reporting stays best-effort.
        }
      }
      const priorMode = deps.sessions.status().mode;
      deps.sessions.setMode("awaiting_human", deps.subagentId);
      try {
        const resolution = await deps.handoffs.requestHandoff({
          kind: args.kind as BrowserHandoffKind,
          title: args.title,
          message: args.message,
          ...(args.codeHint === undefined ? {} : { codeHint: args.codeHint }),
          subagentId: deps.subagentId,
        });
        finishStep(stepId, resolution.action === "abort" ? "failed" : "done", startedAt);
        const payload = {
          action: resolution.action,
          ...(resolution.action === "submit_code" ? { code: resolution.code } : {}),
          ...(resolution.action === "abort" && resolution.reason !== undefined ? { reason: resolution.reason } : {}),
        };
        return scrubResult({
          output: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
          details: { action: resolution.action },
        });
      } catch (error) {
        finishStep(stepId, "failed", startedAt);
        return scrubResult(failure(error));
      } finally {
        // Restore agent control only while nobody else claimed a different mode; a human takeover
        // or an external abort must not be overridden here.
        const mode = deps.sessions.status().mode;
        if (mode === "awaiting_human") {
          try {
            deps.sessions.setMode(priorMode === "awaiting_human" ? "agent_running" : priorMode, deps.subagentId);
          } catch {
            // Mode transitions are guarded by the session manager; losing the race is harmless.
          }
        }
      }
    },
  });

  return [
    { ...navigate, governance: BROWSER_GOVERNANCE },
    { ...snapshot, governance: READ_GOVERNANCE },
    { ...click, governance: BROWSER_GOVERNANCE },
    { ...type, governance: BROWSER_GOVERNANCE },
    { ...pressKey, governance: BROWSER_GOVERNANCE },
    { ...scroll, governance: BROWSER_GOVERNANCE },
    { ...wait, governance: READ_GOVERNANCE },
    { ...tabs, governance: BROWSER_GOVERNANCE },
    { ...screenshot, governance: READ_GOVERNANCE },
    { ...requestHumanHelp, governance: BROWSER_GOVERNANCE },
  ];
}
