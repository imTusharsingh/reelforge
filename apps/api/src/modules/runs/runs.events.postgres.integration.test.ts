import { expect, it, vi } from "vitest";
import type { MessageEvent } from "@nestjs/common";
import { runsFixture, viewerContext } from "./runs.fixture.js";
import { RunsEvents } from "./runs.events.js";

const fixture = runsFixture();

it.skipIf(!process.env.DATABASE_URL)(
  "delivers a later Postgres commit and resumes after the last delivered ID without Redis",
  async () => {
    const t = await fixture.tenant("L2", 30);
    const context = await viewerContext(t);
    const { store } = t;
    const run = await store.get(context, t.run.id);
    const transport = new RunsEvents(store);
    const drained = Promise.withResolvers<void>();
    const storedEvents = store.events.bind(store);
    const read = vi.spyOn(store, "events").mockImplementationOnce(async (...args) => {
      const batch = await storedEvents(...args);
      drained.resolve();
      return batch;
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const before = vi.fn<(event: MessageEvent) => void>();
    const old = transport.stream(context, run.id, run.revision).subscribe(before);
    let current: typeof old | undefined;
    try {
      await drained.promise;
      const update = (phase: number): ReturnType<RunsEvents["publish"]> =>
        store
          .mutate(context, run.id, "stage_started", async () => ({
            value: null,
            payload: { phase },
          }))
          .then(({ event }) => transport.publish(event));
      await update(1);
      await vi.advanceTimersByTimeAsync(30_000);
      const ids = (messages: [MessageEvent][]): (string | undefined)[] =>
        messages.flatMap(([event]) => (event.id === undefined ? [] : [event.id]));
      const first = String(run.revision + 1);
      await expect.poll(() => ids(before.mock.calls)).toEqual([first]);
      old.unsubscribe();
      await update(2);
      const after = vi.fn<(event: MessageEvent) => void>();
      current = transport.stream(context, run.id, Number(first)).subscribe(after);
      const second = String(run.revision + 2);
      await expect.poll(() => ids(after.mock.calls)).toEqual([second]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(ids(after.mock.calls)).toEqual([second]);
      expect(ids(before.mock.calls)).toEqual([first]);
    } finally {
      old.unsubscribe();
      current?.unsubscribe();
      await transport.close();
      read.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.skipIf(!process.env.DATABASE_URL).each(["suspension", "membership removal", "archival"])(
  "closes an established stream before delivering a batch after %s",
  async (change) => {
    const t = await fixture.tenant();
    const context = await viewerContext(t);
    const stream = new RunsEvents(t.store);
    const first = Promise.withResolvers<void>();
    const complete = vi.fn();
    const received: string[] = [];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const sub = stream.stream(context, t.run.id, 0).subscribe({
      next(event) {
        if (event.id) {
          received.push(event.id);
          first.resolve();
        }
      },
      complete,
    });
    try {
      await first.promise;
      const before = [...received];
      if (change === "membership removal")
        await t.db.workspaceMembership.delete({
          where: {
            workspaceId_userId: { workspaceId: context.workspaceId, userId: context.userId },
          },
        });
      else if (change === "archival")
        await t.db.workspace.update({
          where: { id: context.workspaceId },
          data: { archivedAt: new Date() },
        });
      else
        await t.db.user.update({
          where: { id: context.userId },
          data: { suspendedAt: new Date() },
        });
      await t.store.mutate(context, t.run.id, "stage_started", async () => ({
        value: null,
        payload: {},
      }));
      await vi.advanceTimersByTimeAsync(30_000);
      await expect.poll(() => complete.mock.calls.length).toBe(1);
      expect(received).toEqual(before);
      expect(sub.closed).toBe(true);
    } finally {
      sub.unsubscribe();
      await stream.close();
      vi.useRealTimers();
    }
  },
);
