import type { ServerResponse } from "node:http";
import { PERSISTED_SSE_EVENTS, type SseEventStore } from "./event-store.js";

export type SseEventName =
  | "snapshot"
  | "request.queued"
  | "queue.changed"
  | "request.running"
  | "request.done"
  | "request.failed"
  | "request.aborted"
  | "request.steered"
  | "steer.done"
  | "model.changed"
  | "providers.changed"
  | "host.message"
  | "connector.changed"
  | "mcp.changed"
  | "skills.changed"
  | "credential.request"
  | "approval.requested"
  | "approval.resolved"
  | "subagent.updated"
  | "browser.status"
  | "browser.handoff.requested"
  | "browser.handoff.resolved"
  | "secret.injection.requested"
  | "secret.injection.resolved"
  | "runtime.event"
  | "runtime.approval"
  | "live.stream"
  | "heartbeat";

type Client = { readonly id: number; readonly res: ServerResponse };

const HEARTBEAT_MS = 15_000;

export class EventHub {
  private readonly clients = new Map<number, Client>();
  private readonly heartbeat: NodeJS.Timeout;
  private nextId = 1;
  private closed = false;
  private store: SseEventStore | undefined;

  constructor(private readonly log: (line: string) => void = (line) => console.error(line)) {
    this.heartbeat = setInterval(() => this.sendComment(`heartbeat ${Date.now()}`), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  attachStore(store: SseEventStore): void {
    this.store = store;
  }

  latestEventId(): number {
    return this.store?.latestId() ?? 0;
  }

  get size(): number {
    return this.clients.size;
  }

  add(res: ServerResponse, initial: readonly { event: SseEventName; data: unknown }[] = []): () => void {
    if (this.closed) {
      res.end();
      return () => {};
    }
    const id = this.nextId++;
    this.clients.set(id, { id, res });
    this.write(res, "retry: 2000\n\n");
    for (const event of initial) this.sendTo(res, event.event, event.data);
    const remove = () => this.clients.delete(id);
    res.on("close", remove);
    res.on("error", remove);
    return remove;
  }

  broadcast(event: SseEventName, data: unknown): void {
    const cursorId = this.store !== undefined && PERSISTED_SSE_EVENTS.has(event)
      ? this.store.append(event, data)
      : undefined;
    for (const { res } of [...this.clients.values()]) this.sendTo(res, event, data, cursorId);
  }

  private sendTo(res: ServerResponse, event: SseEventName, data: unknown, cursorId?: number, replayed = false): void {
    const idLine = cursorId === undefined ? "" : `id: ${cursorId}\n`;
    const payload = replayed && data !== null && typeof data === "object" && !Array.isArray(data)
      ? { ...(data as Record<string, unknown>), replayed: true }
      : data;
    this.write(res, `${idLine}event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  }

  storeEventsAfter(after: number): { id: number; event: string; data: unknown; createdAt: number; replayed: true }[] {
    if (this.store === undefined) return [];
    return this.store.after(after).map((stored) => ({
      id: stored.id,
      event: stored.eventType,
      data: stored.payload,
      createdAt: stored.createdAt,
      replayed: true as const,
    }));
  }

  replayAfter(res: ServerResponse, after: number): number {
    if (this.store === undefined) return 0;
    let total = 0;
    let cursor = after;
    for (;;) {
      const events = this.store.after(cursor);
      if (events.length === 0) break;
      for (const stored of events) {
        this.sendTo(res, stored.eventType as SseEventName, stored.payload, stored.id, true);
      }
      total += events.length;
      const lastId = events[events.length - 1]!.id;
      if (lastId <= cursor) break;
      cursor = lastId;
    }
    return total;
  }

  private sendComment(comment: string): void {
    for (const { res } of [...this.clients.values()]) this.write(res, `: ${comment}\n\n`);
  }

  private write(res: ServerResponse, chunk: string): void {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(chunk);
    } catch (error) {
      this.log(`SSE write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const { res } of this.clients.values()) {
      try {
        res.end();
      } catch {
      }
    }
    this.clients.clear();
  }
}
