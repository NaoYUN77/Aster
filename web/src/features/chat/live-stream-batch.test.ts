import { describe, expect, it, vi } from "vitest";
import type { LiveStreamSnapshot } from "@/api/events";
import { createLiveStreamBatcher } from "./live-stream-batch";

function live(text: string): LiveStreamSnapshot {
  return {
    running: true,
    text,
    thinking: "",
    model: "test-model",
    tools: [],
    compacting: false,
  };
}

/** 手动驱动的 rAF：schedule 排入队列，runFrame 统一执行一轮回调。 */
function fakeRaf() {
  const queue = new Map<number, () => void>();
  let nextId = 1;
  return {
    schedule: (cb: () => void) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    },
    cancel: (id: number) => {
      queue.delete(id);
    },
    runFrame() {
      const cbs = [...queue.values()];
      queue.clear();
      for (const cb of cbs) cb();
    },
    pendingCount: () => queue.size,
  };
}

describe("createLiveStreamBatcher（live.stream rAF 合批）", () => {
  it("同一帧内到达的多个快照只写入最新一份，每帧至多一次写入", () => {
    const raf = fakeRaf();
    const write = vi.fn();
    const batcher = createLiveStreamBatcher(write, raf.schedule, raf.cancel);

    batcher.schedule(live("t1"));
    batcher.schedule(live("t12"));
    batcher.schedule(live("t123"));

    expect(raf.pendingCount()).toBe(1);
    raf.runFrame();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(live("t123"));
  });

  it("跨帧各自写入一次", () => {
    const raf = fakeRaf();
    const write = vi.fn();
    const batcher = createLiveStreamBatcher(write, raf.schedule, raf.cancel);

    batcher.schedule(live("a"));
    raf.runFrame();
    batcher.schedule(live("ab"));
    raf.runFrame();

    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(2, live("ab"));
  });

  it("cancel 丢弃未落盘的合批帧并取消排队的 rAF", () => {
    const raf = fakeRaf();
    const write = vi.fn();
    const batcher = createLiveStreamBatcher(write, raf.schedule, raf.cancel);

    batcher.schedule(live("tail-token"));
    batcher.cancel();
    raf.runFrame();

    expect(write).not.toHaveBeenCalled();
    expect(raf.pendingCount()).toBe(0);
  });

  it("cancel 之后仍可正常 schedule", () => {
    const raf = fakeRaf();
    const write = vi.fn();
    const batcher = createLiveStreamBatcher(write, raf.schedule, raf.cancel);

    batcher.schedule(live("old"));
    batcher.cancel();
    batcher.schedule(live("new"));
    raf.runFrame();

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(live("new"));
  });
});
