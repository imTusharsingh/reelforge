import { afterEach, describe, expect, it, vi } from "vitest";
import { watchRunPolling } from "./progress-poll";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("short-lived progress polling", () => {
  it("loads detail only on a new revision and backs off while quiet", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { visibilityState: "visible" });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ revision: 3, quiet: false }))
      .mockResolvedValueOnce(Response.json({ revision: 3, quiet: false }))
      .mockResolvedValueOnce(Response.json({ revision: 4, quiet: true }))
      .mockResolvedValue(Response.json({ revision: 4, quiet: true }));
    vi.stubGlobal("fetch", fetcher);
    const update = vi.fn(),
      connection = vi.fn();
    const close = watchRunPolling("workspace", "run", update, connection);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(
        "/api/v1/runs/run/progress?workspaceId=workspace",
        expect.objectContaining({ credentials: "include", cache: "no-store" }),
      );
      expect(update).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(update).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(update).toHaveBeenCalledTimes(2);
      expect(connection).toHaveBeenLastCalledWith("Live");
      await vi.advanceTimersByTimeAsync(29_999);
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      close();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("does not repeatedly request a run after losing authorization", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetcher);
    const update = vi.fn(),
      connection = vi.fn();
    const stop = watchRunPolling("workspace", "run", update, connection);
    await vi.advanceTimersByTimeAsync(90_000);
    stop();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(connection).toHaveBeenCalledWith("Live updates unavailable");
  });
});
