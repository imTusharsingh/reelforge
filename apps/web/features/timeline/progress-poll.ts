import { RunProgressProbeSchema } from "../../../../packages/contracts/src/run-experience";
const activeMs = 2_000;
const quietMs = 30_000;
// Run detail includes artifact links signed for five minutes. Renew them through
// the same authorized probe even when the run itself has not changed.
const renewDetailMs = 4 * 60_000;

/** A single in-flight progress probe, with bounded renewal of signed artifact links. */
export function watchRunPolling(
  workspaceId: string,
  id: string,
  update: () => void,
  connection: (status: string) => void,
): () => void {
  const path = `/api/v1/runs/${encodeURIComponent(id)}/progress?workspaceId=${encodeURIComponent(workspaceId)}`;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sequence = -1;
  let delay = activeMs;
  let lastRefresh = 0;
  const schedule = (): void => {
    if (controller.signal.aborted) return;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    timer = setTimeout(() => void poll(), hidden ? Math.max(quietMs, delay) : delay);
  };

  const poll = async (): Promise<void> => {
    try {
      const response = await fetch(path, {
        cache: "no-store",
        credentials: "include",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
      });
      if ([401, 403, 404].includes(response.status)) {
        if (!controller.signal.aborted) connection("Live updates unavailable");
        return;
      }
      if (!response.ok) throw new Error("Progress probe failed");
      const data = RunProgressProbeSchema.parse(await response.json());
      if (controller.signal.aborted) return;
      connection("Live");
      const changed = data.revision > sequence;
      if (changed) {
        sequence = data.revision;
        delay = activeMs;
      } else delay = Math.min(15_000, delay * 2);
      const now = Date.now();
      if (changed || now - lastRefresh >= renewDetailMs) {
        lastRefresh = now;
        update();
      }
      if (data.quiet) delay = quietMs;
    } catch {
      if (controller.signal.aborted) return;
      connection("Reconnecting…");
      delay = Math.min(quietMs, Math.max(5_000, delay * 2));
    }
    schedule();
  };

  void poll();
  return (): void => {
    controller.abort();
    if (timer !== undefined) clearTimeout(timer);
  };
}
