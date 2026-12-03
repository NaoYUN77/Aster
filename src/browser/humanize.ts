// Humanized CDP operation engine (AC-25 / AC-26):
// - Cubic Bezier smooth mouse movement with subtle jitter + natural press pause (40..110ms)
// - Character-by-character typing with random inter-keystroke intervals (35..110ms), never logging
//   or emitting plaintext characters into telemetry
// - Eased multi-segment smooth wheel scrolling
// - Lightweight normalized cursor telemetry callbacks for the live viewport AI cursor overlay
//
// Strictly forbidden: any CAPTCHA/slider solving or bypass logic.

import type { BrowserCursorTelemetry } from "./types.js";

export type Point = { readonly x: number; readonly y: number };

export type HumanizeConfig = {
  /** Enabled by default; tests may pass false for instant deterministic execution. */
  readonly enabled: boolean;
  /**
   * "char" (default): realistic keyDown/char/keyUp per character.
   * "insert": single Input.insertText for the whole text — ~3x fewer round
   * trips while control keys (Enter/Tab/Backspace) still get real key events.
   */
  readonly typing?: "char" | "insert";
  readonly rng?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
};

export type HumanizedMouseDriver = {
  readonly viewport: { readonly width: number; readonly height: number };
  dispatchMouse(
    type: "mousePressed" | "mouseReleased" | "mouseMoved",
    x: number,
    y: number,
    opts?: { button?: string; clickCount?: number },
  ): Promise<void>;
  typeText(text: string): Promise<void>;
  typeChar?: (ch: string) => Promise<void>;
  scroll(deltaX: number, deltaY: number, x?: number, y?: number): Promise<void>;
};

export type CursorEmitter = (cursor: BrowserCursorTelemetry) => void;

export type BezierStep = {
  readonly x: number;
  readonly y: number;
  readonly delayMs: number;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function randomBetween(rng: () => number, min: number, max: number): number {
  return min + rng() * (max - min);
}

/** Eases progress t in [0,1] with slow start and gentle settle at the target. */
function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * Generates a natural cubic Bezier mouse path from `from` to `to` with slight perpendicular
 * curvature and micro-jitter. The final point is always the exact target `(to.x, to.y)`.
 */
export function generateBezierPath(
  from: Point,
  to: Point,
  opts: { rng?: () => number; steps?: number } = {},
): BezierStep[] {
  const rng = opts.rng ?? Math.random;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);

  const steps = opts.steps ?? Math.max(6, Math.min(20, Math.round(distance / 32) + 5));
  if (distance < 1) {
    return [{ x: Math.round(to.x), y: Math.round(to.y), delayMs: 0 }];
  }

  // Perpendicular unit vector for gentle organic arc.
  const nx = -dy / distance;
  const ny = dx / distance;
  const arcScale = Math.min(80, Math.max(8, distance * 0.16));
  const arcSign = rng() < 0.5 ? -1 : 1;

  const cp1x = from.x + dx * randomBetween(rng, 0.22, 0.38) + nx * arcSign * randomBetween(rng, 0.3, 1) * arcScale;
  const cp1y = from.y + dy * randomBetween(rng, 0.22, 0.38) + ny * arcSign * randomBetween(rng, 0.3, 1) * arcScale;
  const cp2x = from.x + dx * randomBetween(rng, 0.62, 0.8) + nx * arcSign * randomBetween(rng, -0.35, 0.65) * arcScale;
  const cp2y = from.y + dy * randomBetween(rng, 0.62, 0.8) + ny * arcSign * randomBetween(rng, -0.35, 0.65) * arcScale;

  const points: BezierStep[] = [];
  for (let i = 1; i <= steps; i++) {
    const rawT = i / steps;
    const t = easeInOutCubic(rawT);
    const mt = 1 - t;
    const bx =
      mt * mt * mt * from.x +
      3 * mt * mt * t * cp1x +
      3 * mt * t * t * cp2x +
      t * t * t * to.x;
    const by =
      mt * mt * mt * from.y +
      3 * mt * mt * t * cp1y +
      3 * mt * t * t * cp2y +
      t * t * t * to.y;

    const isLast = i === steps;
    // Slight micro-jitter on intermediate points only; final coordinate lands exactly on target.
    const jitterX = isLast ? 0 : (rng() - 0.5) * 1.6;
    const jitterY = isLast ? 0 : (rng() - 0.5) * 1.6;
    const delayMs = isLast
      ? Math.round(randomBetween(rng, 10, 22))
      : Math.round(randomBetween(rng, 8, 20));

    points.push({
      x: Math.round(bx + jitterX),
      y: Math.round(by + jitterY),
      delayMs,
    });
  }
  return points;
}

export function buildCursorTelemetry(
  viewport: { readonly width: number; readonly height: number },
  px: number,
  py: number,
  opts: { label?: string; clicking?: boolean; visible?: boolean; timestamp?: number } = {},
): BrowserCursorTelemetry {
  const width = Math.max(1, viewport.width);
  const height = Math.max(1, viewport.height);
  return {
    x: clamp01(px / width),
    y: clamp01(py / height),
    px: Math.round(px),
    py: Math.round(py),
    ...(opts.label === undefined ? {} : { label: opts.label }),
    clicking: opts.clicking ?? false,
    visible: opts.visible ?? true,
    timestamp: opts.timestamp ?? Date.now(),
  };
}

/**
 * Moves mouse smoothly along a cubic Bezier curve and clicks with natural press-hold duration
 * (40..110ms). Emits lightweight normalized cursor telemetry along the trajectory.
 */
export async function humanizedMoveAndClick(
  driver: HumanizedMouseDriver,
  from: Point,
  to: Point,
  opts: {
    readonly button?: "left" | "right";
    readonly clickCount?: number;
    readonly label?: string;
    readonly config?: HumanizeConfig;
    readonly onCursor?: CursorEmitter;
  } = {},
): Promise<Point> {
  const enabled = opts.config?.enabled ?? true;
  const rng = opts.config?.rng ?? Math.random;
  const sleep = opts.config?.sleep ?? defaultSleep;
  const button = opts.button ?? "left";
  const clickCount = opts.clickCount ?? 1;

  const emit = (px: number, py: number, clicking: boolean, label?: string) => {
    opts.onCursor?.(buildCursorTelemetry(driver.viewport, px, py, { clicking, visible: true, ...(label ? { label } : {}) }));
  };

  if (enabled) {
    const path = generateBezierPath(from, to, { rng });
    for (const step of path) {
      await driver.dispatchMouse("mouseMoved", step.x, step.y);
      emit(step.x, step.y, false, opts.label);
      if (step.delayMs > 0) await sleep(step.delayMs);
    }
  } else {
    await driver.dispatchMouse("mouseMoved", to.x, to.y);
    emit(to.x, to.y, false, opts.label);
  }

  for (let i = 1; i <= clickCount; i++) {
    await driver.dispatchMouse("mousePressed", to.x, to.y, { button, clickCount: i });
    emit(to.x, to.y, true, opts.label);
    if (enabled) {
      await sleep(Math.round(randomBetween(rng, 40, 110)));
    }
    await driver.dispatchMouse("mouseReleased", to.x, to.y, { button, clickCount: i });
    emit(to.x, to.y, false, opts.label);
    if (enabled && i < clickCount) {
      await sleep(Math.round(randomBetween(rng, 55, 105)));
    }
  }

  return { x: to.x, y: to.y };
}

/**
 * Types text character by character with human-like random cadence (35..110ms per character).
 * Security invariant: `text` is NEVER emitted to `onCursor` or included in any label.
 */
export async function humanizedTypeText(
  driver: HumanizedMouseDriver,
  text: string,
  opts: {
    readonly position?: Point;
    readonly label?: string;
    readonly config?: HumanizeConfig;
    readonly onCursor?: CursorEmitter;
  } = {},
): Promise<void> {
  const enabled = opts.config?.enabled ?? true;
  const rng = opts.config?.rng ?? Math.random;
  const sleep = opts.config?.sleep ?? defaultSleep;
  const pos = opts.position ?? {
    x: Math.round(driver.viewport.width / 2),
    y: Math.round(driver.viewport.height / 2),
  };

  if (opts.onCursor !== undefined) {
    opts.onCursor(buildCursorTelemetry(driver.viewport, pos.x, pos.y, {
      clicking: false,
      visible: true,
      label: opts.label ?? "输入中",
    }));
  }

  if (!enabled || opts.config?.typing === "insert") {
    await driver.typeText(text);
    return;
  }

  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (driver.typeChar !== undefined) {
      await driver.typeChar(ch);
    } else {
      await driver.typeText(ch);
    }
    if (i < chars.length - 1) {
      await sleep(Math.round(randomBetween(rng, 35, 110)));
    }
  }
}

/**
 * Splits a scroll delta into 3..7 eased wheel segments so scrolling feels natural and smooth,
 * while guaranteeing the exact total `(deltaX, deltaY)` is preserved.
 */
export async function humanizedScroll(
  driver: HumanizedMouseDriver,
  deltaX: number,
  deltaY: number,
  opts: {
    readonly x?: number;
    readonly y?: number;
    readonly label?: string;
    readonly config?: HumanizeConfig;
    readonly onCursor?: CursorEmitter;
  } = {},
): Promise<void> {
  const enabled = opts.config?.enabled ?? true;
  const rng = opts.config?.rng ?? Math.random;
  const sleep = opts.config?.sleep ?? defaultSleep;
  const x = opts.x ?? Math.round(driver.viewport.width / 2);
  const y = opts.y ?? Math.round(driver.viewport.height / 2);

  if (opts.onCursor !== undefined) {
    opts.onCursor(buildCursorTelemetry(driver.viewport, x, y, {
      clicking: false,
      visible: true,
      label: opts.label ?? "滚动中",
    }));
  }

  if (!enabled || (Math.abs(deltaX) < 20 && Math.abs(deltaY) < 20)) {
    await driver.scroll(deltaX, deltaY, x, y);
    return;
  }

  const magnitude = Math.max(Math.abs(deltaX), Math.abs(deltaY));
  const segments = Math.max(3, Math.min(7, Math.round(magnitude / 120) + 2));

  // Ease-out weight distribution: larger initial impulse tapering gently to rest.
  const weights: number[] = [];
  let weightSum = 0;
  for (let i = 0; i < segments; i++) {
    const w = 1 - (i / segments) * 0.55;
    weights.push(w);
    weightSum += w;
  }

  let sentX = 0;
  let sentY = 0;
  for (let i = 0; i < segments; i++) {
    const isLast = i === segments - 1;
    const stepX = isLast ? deltaX - sentX : Math.round((deltaX * weights[i]!) / weightSum);
    const stepY = isLast ? deltaY - sentY : Math.round((deltaY * weights[i]!) / weightSum);
    sentX += stepX;
    sentY += stepY;
    if (stepX !== 0 || stepY !== 0) {
      await driver.scroll(stepX, stepY, x, y);
    }
    if (!isLast) {
      await sleep(Math.round(randomBetween(rng, 25, 65)));
    }
  }
}
