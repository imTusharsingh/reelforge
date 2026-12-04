import { describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ constructor: vi.fn(), close: vi.fn() }));
vi.mock("bullmq", () => ({
  DelayedError: class DelayedError extends Error {},
  Worker: class {
    public constructor(...args: unknown[]) {
      mock.constructor(...args);
    }
    public on(): void {}
    public async waitUntilReady(): Promise<void> {}
    public async close(force: boolean): Promise<void> {
      mock.close(force);
    }
  },
}));
vi.mock("@reelforge/api/orchestration-queue", () => ({
  parseRedisConnection: (): object => ({ host: "localhost" }),
}));
import { createVideoRunsConsumer, videoRunConcurrency } from "./video-runs.js";

describe("VideoRun worker lifecycle", () => {
  it("accepts one render on A1 and validates the worker limit before consuming", () => {
    expect(videoRunConcurrency()).toBe(4);
    expect(videoRunConcurrency("1")).toBe(1);
    expect(videoRunConcurrency("32")).toBe(32);
    for (const value of ["", "0", "-1", "1.5", "33", "auto"])
      expect(() => videoRunConcurrency(value)).toThrow();
  });
  it("closes the Redis consumer if initial recovery fails", async () => {
    const failure = new Error("recovery unavailable");
    const runtime = {
      queueName: "fixture",
      process: vi.fn(),
      recover: vi.fn().mockRejectedValue(failure),
    };
    mock.close.mockClear();
    await expect(
      createVideoRunsConsumer({ get: () => runtime } as never, "redis://unused"),
    ).rejects.toBe(failure);
    expect(mock.close).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("recovers at startup, preserves delayed dependencies and closes the consumer", async () => {
    const runtime = {
      queueName: "v3",
      process: vi.fn().mockResolvedValue(12000),
      recover: vi.fn().mockResolvedValue(undefined),
    };
    const app = { get: vi.fn().mockReturnValue(runtime) };
    const ready = vi.spyOn(console, "info").mockImplementation(() => {});
    const consumer = await createVideoRunsConsumer(app as never, "redis://unused");
    expect(ready).toHaveBeenCalledWith("[video-run-worker] ready", { queue: "v3", concurrency: 4 });
    ready.mockRestore();
    const process = mock.constructor.mock.calls.at(-1)![1] as (
      job: object,
      token: string,
    ) => Promise<void>;
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    await expect(process({ data: { run: "fixture" }, moveToDelayed }, "token")).rejects.toThrow();
    expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "token");
    runtime.process.mockResolvedValue(null);
    await process({ data: {}, moveToDelayed }, "token");
    expect(runtime.recover).toHaveBeenCalledOnce();
    await consumer.recover();
    expect(runtime.recover).toHaveBeenCalledTimes(2);
    await consumer.close();
  });
});
