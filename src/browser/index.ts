export type {
  BrowserControlMode,
  BrowserCursorTelemetry,
  BrowserHandoffKind,
  BrowserHandoffResolveInput,
  BrowserHandoffView,
  BrowserInputEvent,
  BrowserStatusSnapshot,
  BrowserStepItem,
  BrowserTabInfo,
} from "./types.js";
export { assertSafeBrowserUrl, BrowserSecurityError, isDomainAllowed } from "./security.js";
export { CdpBrowserClient, type AxElement, type ScreencastFrame, type ScreencastOptions } from "./cdp-client.js";
export {
  buildCursorTelemetry,
  generateBezierPath,
  humanizedMoveAndClick,
  humanizedScroll,
  humanizedTypeText,
  type BezierStep,
  type CursorEmitter,
  type HumanizeConfig,
  type HumanizedMouseDriver,
} from "./humanize.js";
export {
  BrowserNotInteractiveError,
  BrowserSessionManager,
  type BrowserLease,
  type ViewerOptions,
} from "./session-manager.js";
export {
  BrowserHandoffService,
  HandoffNotFoundError,
  type BrowserHandoffRequest,
  type BrowserHandoffServiceDeps,
} from "./handoff-service.js";
export { BROWSER_TOOL_NAMES, createBrowserTools, type BrowserToolDeps } from "./tools.js";
import type { SecretInjectionVault } from "../secrets/injection-vault.js";
import type { BrowserHandoffService } from "./handoff-service.js";
import type { BrowserSessionManager } from "./session-manager.js";

/** The assembled browser feature: session manager + human handoffs + the secret vault it injects. */
export type BrowserRuntime = {
  readonly sessions: BrowserSessionManager;
  readonly handoffs: BrowserHandoffService;
  readonly vault: SecretInjectionVault;
  readonly configured: boolean;
};
