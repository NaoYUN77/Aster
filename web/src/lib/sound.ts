import { useSoundStore } from "@/store/sound";

/**
 * 本地合成提示音（Web Audio），不加载外网音频，也不使用任何现成音效文件。
 *
 * - attention：高辨识度三连清脆铃音（审批/接管/提醒）
 * - success：清脆上升双音叮咚（回复完成）
 * - error：清晰双低音提示（失败/告警）
 *
 * 浏览器要求首次用户手势后才能出声；App 挂载时调用 initAudioUnlock()，
 * 在第一次 pointerdown / keydown / touchstart 时创建并 resume AudioContext。
 */

export type SoundCue = "attention" | "success" | "error";

type AudioContextConstructor = typeof AudioContext;

let context: AudioContext | null = null;

function audioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (context) return context;
  const ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioContextConstructor })
      .webkitAudioContext;
  if (!ctor) return null;
  try {
    context = new ctor();
  } catch {
    context = null;
  }
  return context;
}

export function initAudioUnlock(): () => void {
  if (typeof window === "undefined") return () => {};

  const cleanup = () => {
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
    window.removeEventListener("touchstart", unlock);
  };

  const unlock = () => {
    const ctx = audioContext();
    if (!ctx) {
      cleanup();
      return;
    }
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    cleanup();
  };

  window.addEventListener("pointerdown", unlock, { passive: true });
  window.addEventListener("keydown", unlock);
  window.addEventListener("touchstart", unlock, { passive: true });
  return cleanup;
}

function tone(
  ctx: AudioContext,
  options: {
    frequency: number;
    endFrequency?: number;
    startAt: number;
    duration: number;
    gain: number;
    type?: OscillatorType;
  },
): void {
  const oscillator = ctx.createOscillator();
  const amp = ctx.createGain();

  oscillator.type = options.type ?? "sine";
  oscillator.frequency.setValueAtTime(options.frequency, options.startAt);
  if (options.endFrequency !== undefined) {
    oscillator.frequency.exponentialRampToValueAtTime(
      options.endFrequency,
      options.startAt + options.duration,
    );
  }

  amp.gain.setValueAtTime(0.0001, options.startAt);
  amp.gain.exponentialRampToValueAtTime(
    options.gain,
    options.startAt + 0.008,
  );
  amp.gain.exponentialRampToValueAtTime(
    0.0001,
    options.startAt + options.duration,
  );

  oscillator.connect(amp);
  amp.connect(ctx.destination);
  oscillator.start(options.startAt);
  oscillator.stop(options.startAt + options.duration + 0.02);
}

/**
 * 多谐波铃声：基音 + 柔和二次/三次泛音，快起音、清脆衰减包络。
 * 泛音比例克制（0.42 / 0.2），保证辨识度同时不刺耳。
 */
function bell(
  ctx: AudioContext,
  options: {
    frequency: number;
    startAt: number;
    duration: number;
    gain: number;
  },
): void {
  const { frequency, startAt, duration, gain } = options;
  tone(ctx, { frequency, startAt, duration, gain });
  tone(ctx, { frequency: frequency * 2, startAt, duration: duration * 0.82, gain: gain * 0.42 });
  tone(ctx, { frequency: frequency * 3, startAt, duration: duration * 0.55, gain: gain * 0.2 });
}

export function playCue(cue: SoundCue): void {
  if (useSoundStore.getState().muted) return;

  const ctx = audioContext();
  if (!ctx) return;
  if (ctx.state !== "running") {
    // 还没有用户手势解锁时保持安静；unlock 后自然恢复。
    void ctx.resume().catch(() => {});
    return;
  }

  const now = ctx.currentTime + 0.01;

  switch (cue) {
    case "attention": {
      // 高辨识度三连清脆铃音（0.55s）：用于敏感审批、定时提醒与凭据授权。
      bell(ctx, { frequency: 987.77, startAt: now, duration: 0.16, gain: 0.3 }); // B5
      bell(ctx, { frequency: 1174.66, startAt: now + 0.16, duration: 0.16, gain: 0.32 }); // D6
      bell(ctx, { frequency: 1567.98, startAt: now + 0.32, duration: 0.23, gain: 0.36 }); // G6
      break;
    }
    case "success": {
      // 清脆上升双音叮咚（0.35s）：用于回复完成、子任务结束与操作成功。
      bell(ctx, { frequency: 880, startAt: now, duration: 0.16, gain: 0.3 }); // A5
      bell(ctx, { frequency: 1318.51, startAt: now + 0.13, duration: 0.22, gain: 0.34 }); // E6
      break;
    }
    case "error": {
      // 清晰双低音提示（0.35s）：用于失败与告警。
      bell(ctx, { frequency: 220, startAt: now, duration: 0.15, gain: 0.32 }); // A3
      bell(ctx, { frequency: 164.81, startAt: now + 0.17, duration: 0.18, gain: 0.34 }); // E3
      break;
    }
  }
}
