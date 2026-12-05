import { expect, it, vi } from "vitest";
import type { MessageEvent } from "@nestjs/common";
import { runsFixture } from "./runs.fixture.js";
import { RunsEvents } from "./runs.events.js";

const fixture = runsFixture();

it.skipIf(!process.env.DATABASE_URL)(
  "delivers a later Postgres commit and resumes after the last delivered ID without Redis",
  async () => {
    const t = await fixture.tenant("L2", 30);
    const { context, store } = t;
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
