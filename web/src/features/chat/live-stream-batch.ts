import type { LiveStreamSnapshot } from "@/api/events";

/**
 * 高频 live.stream 事件的 rAF 合批器：
 * - 同一帧内到达的多个快照只把最新一份写入 store，每帧至多一次 setState，
 *   避免每个 token 都触发一次 zustand 广播 + React 渲染调度；
 * - `cancel()` 丢弃未落盘的合批帧，防止延迟帧在 clearLiveStream 之后把
 *   已结束的流重新写回（request.done/failed/aborted 与卸载清理都会调用）。
 */
export function createLiveStreamBatcher(
  write: (live: LiveStreamSnapshot) => void,
  schedule: (cb: () => void) => number = (cb) => window.requestAnimationFrame(cb),
  cancelSchedule: (id: number) => void = (id) => window.cancelAnimationFrame(id),
) {
  let pending: LiveStreamSnapshot | null = null;
  let rafId: number | null = null;

  const flush = () => {
    rafId = null;
    const live = pending;
    pending = null;
    if (live !== null) write(live);
  };

  return {
    schedule(live: LiveStreamSnapshot) {
      pending = live;
      if (rafId === null) rafId = schedule(flush);
    },
    /** 丢弃未落盘的合批帧并取消已排队的帧回调。 */
    cancel() {
      pending = null;
      if (rafId !== null) {
        cancelSchedule(rafId);
        rafId = null;
      }
    },
  };
}
