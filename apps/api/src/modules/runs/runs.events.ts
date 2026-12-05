import { RunEventSchema, type RunEvent } from "@reelforge/contracts";
import { Redis } from "ioredis";
import { Observable } from "rxjs";
import type { MessageEvent } from "@nestjs/common";
import type { Context, Event } from "./runs.types.js";
import type { RunsStore } from "./runs.store.js";

const subscribeRetryMs = 2_000;

/** Postgres is the replay log. Redis is a wake-up signal, never the ordering authority. */
export class RunsEvents {
  private readonly publisher?: Redis;
  private subscriber?: Redis;
  private readonly listeners = new Map<string, Set<() => void>>();

  private readonly subscribed = new Set<string>();
  private readonly subscribing = new Map<string, symbol>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();

  private clearRetry(channel: string): void {
    clearTimeout(this.retries.get(channel));
    this.retries.delete(channel);
  }

  private subscribe(channel: string): void {
    if (
      !this.subscriber ||
      !this.listeners.has(channel) ||
      this.subscribed.has(channel) ||
      this.subscribing.has(channel)
    )
      return;
    this.clearRetry(channel);
    const token = Symbol(channel);
    this.subscribing.set(channel, token);
    void this.subscriber.subscribe(channel).then(
      () => {
        if (this.subscribing.get(channel) !== token) return;
        this.subscribing.delete(channel);
        this.subscribed.add(channel);
        for (const wake of this.listeners.get(channel) ?? []) wake();
      },
      () => {
        if (this.subscribing.get(channel) !== token) return;
        this.subscribing.delete(channel);
        this.retries.set(
          channel,
          setTimeout(() => this.subscribe(channel), subscribeRetryMs),
        );
      },
    );
  }

  private watch(channel: string, drain: () => void): () => void {
    if (!this.publisher) {
      drain();
      return (): void => {};
    }
    if (!this.subscriber) {
      this.subscriber = this.publisher.duplicate();
      this.subscriber.on("error", () => undefined);
      this.subscriber.on("ready", () => {
        for (const name of this.listeners.keys()) this.subscribe(name);
      });
      this.subscriber.on("message", (name: string) => {
        for (const wake of this.listeners.get(name) ?? []) wake();
      });
    }
    let listeners = this.listeners.get(channel);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(channel, listeners);
    }
    listeners.add(drain);
    this.subscribe(channel);
    drain();
    return () => {
      listeners.delete(drain);
      if (!listeners.size) {
        this.listeners.delete(channel);
        this.clearRetry(channel);
        this.subscribing.delete(channel);
        this.subscribed.delete(channel);
        void this.subscriber?.unsubscribe(channel).catch(() => undefined);
      }
    };
  }
  public constructor(
    private readonly store: RunsStore,
    redisUrl?: string,
  ) {
    if (redisUrl) {
      this.publisher = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
      this.publisher.on("error", () => undefined);
    }
  }
  public async publish(event: Event): Promise<void> {
    // A missed wake-up cannot lose a committed event: subscribers also drain periodically.
    await this.publisher
      ?.publish(`runs:${event.workspaceId}:${event.runId}`, JSON.stringify(this.contract(event)))
      .catch(() => undefined);
  }
  private async active(context: Context & { sessionId: string }): Promise<boolean> {
    if (!context.sessionId) return false;
    const session = await this.store.db.session.findFirst({
      where: {
        id: context.sessionId,
        userId: context.userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
        user: {
          suspendedAt: null,
          // Access follows current membership in the still-active workspace the
          // stream was opened for, not the state at subscription time.
          memberships: {
            some: { workspaceId: context.workspaceId, workspace: { archivedAt: null } },
          },
        },
      },
      select: { id: true },
    });
    return !!session;
  }

  public stream(
    context: Context & { sessionId: string },
    runId: string,
    after: number,
  ): Observable<MessageEvent> {
    return new Observable((subscriber) => {
      let pending = false;
      let cursor = after,
        draining = false,
        closed = false;
      const drain = async (): Promise<void> => {
        if (closed) return;
        if (draining) {
          pending = true;
          return;
        }
        draining = true;
        try {
          let batch: Event[];
          do {
            pending = false;
            if (!(await this.active(context))) return subscriber.complete();
            batch = await this.store.events(context, runId, cursor);
            // A suspension, logout, membership removal or archival may commit while the batch is read.
            if (batch.length && !(await this.active(context))) return subscriber.complete();
            for (const event of batch) {
              if (closed) return;
              subscriber.next({
                id: String(event.sequence),
                type: event.type,
                data: this.contract(event),
              });
              cursor = event.sequence;
            }
          } while (!closed && (pending || batch.length === 500));
        } catch (error) {
          subscriber.error(error);
        } finally {
          draining = false;
        }
      };
      const unwatch = this.watch(`runs:${context.workspaceId}:${runId}`, () => void drain());
      const heartbeat = setInterval(() => subscriber.next({ comment: "keepalive" }), 15000);
      const fallback = setInterval(() => void drain(), 30000);
      return (): void => {
        closed = true;
        clearInterval(heartbeat);
        clearInterval(fallback);
        unwatch();
      };
    });
  }
  private contract(event: Event): RunEvent {
    return RunEventSchema.parse({
      id: event.id,
      workspaceId: event.workspaceId,
      schemaVersion: event.schemaVersion,
      runId: event.runId,
      stepId: event.stepId,
      sequence: event.sequence,
      type: event.type,
      correlationId: event.correlationId,
      occurredAt: event.occurredAt.toISOString(),
      payload: event.payload,
    });
  }
  public async close(): Promise<void> {
    for (const retry of this.retries.values()) clearTimeout(retry);
    this.listeners.clear();
    this.retries.clear();
    this.subscribing.clear();
    this.subscribed.clear();
    this.subscriber?.disconnect();
    this.publisher?.disconnect();
  }
}
