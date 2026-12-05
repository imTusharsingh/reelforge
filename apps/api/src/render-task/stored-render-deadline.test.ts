import { afterEach, expect, it, vi } from "vitest";
import { withStoredRenderDeadline } from "./stored-render-deadline.js";

afterEach(() => vi.useRealTimers());

it("terminates a hung storage-backed task after thirty minutes", async () => {
  vi.useFakeTimers();
  const hung = Promise.withResolvers<void>();
  const terminate = vi.fn();
  const task = withStoredRenderDeadline(() => hung.promise, terminate);
  await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
  expect(terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(terminate).toHaveBeenCalledOnce();
  hung.resolve();
  await task;
});

it("clears the deadline rather than killing a completed task", async () => {
  vi.useFakeTimers();
  const terminate = vi.fn();
  await expect(
    withStoredRenderDeadline(() => Promise.resolve("completed"), terminate),
  ).resolves.toBe("completed");
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(terminate).not.toHaveBeenCalled();
});
