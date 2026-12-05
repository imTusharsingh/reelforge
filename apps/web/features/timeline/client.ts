import { watchRunPolling } from "./progress-poll";
import {
  EffectiveCapsViewSchema,
  RunDetailViewSchema,
  type RunDetailView,
  RunSummariesSchema,
  RunAutonomyStatusSchema,
  RunUsageSchema,
} from "../../../../packages/contracts/src/run-experience";
import { ensureCsrfToken, withCsrf } from "../../lib/csrf";

export async function runRequest(
  path: string,
  workspaceId: string,
  body?: unknown,
): Promise<unknown> {
  if (body !== undefined) await ensureCsrfToken();
  const scopedPath = path.startsWith("run-experience")
    ? `workspaces/${encodeURIComponent(workspaceId)}/${path}`
    : path;
  const response = await fetch(
    `/api/v1/${scopedPath}${scopedPath.includes("?") ? "&" : "?"}workspaceId=${encodeURIComponent(workspaceId)}`,
    withCsrf({
      credentials: "include",
      ...(body === undefined
        ? {}
        : {
            method: "POST",
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json" },
          }),
    }),
  );
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const message =
      payload && typeof payload === "object" && "message" in payload
        ? String(payload.message)
        : `Request failed (${response.status})`;
    throw new Error(message);
  }
  return response.json().catch(() => null);
}
export type TimelineDetail = RunDetailView & { remainingReshoots: Record<string, number> };

function timelineDetail(value: unknown): TimelineDetail {
  const detail = RunDetailViewSchema.parse(value);
  const remainingReshoots: Record<string, number> = {};
  if (value && typeof value === "object" && "remainingReshoots" in value) {
    const counts = value.remainingReshoots;
    if (!counts || typeof counts !== "object" || Array.isArray(counts))
      throw new Error("Invalid reshoot allowance");
    for (const [key, count] of Object.entries(counts)) {
      if (
        !/^shot-\d+$/.test(key) ||
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0
      )
        throw new Error("Invalid reshoot allowance");
      remainingReshoots[key] = count;
    }
  }
  return { ...detail, remainingReshoots };
}

export const runClient = {
  caps: async (workspaceId: string): Promise<ReturnType<typeof EffectiveCapsViewSchema.parse>> =>
    EffectiveCapsViewSchema.parse(
      await runRequest(`workspaces/${workspaceId}/usage/budgets`, workspaceId),
    ),
  list: async (workspaceId: string): Promise<ReturnType<typeof RunSummariesSchema.parse>> =>
    RunSummariesSchema.parse(await runRequest("run-experience", workspaceId)),
  detail: async (workspaceId: string, id: string): Promise<TimelineDetail> =>
    timelineDetail(await runRequest(`runs/${id}`, workspaceId)),
  status: async (
    workspaceId: string,
    id: string,
  ): Promise<ReturnType<typeof RunAutonomyStatusSchema.parse>> =>
    RunAutonomyStatusSchema.parse(await runRequest(`run-experience/${id}/autonomy`, workspaceId)),
  usage: async (workspaceId: string): Promise<ReturnType<typeof RunUsageSchema.parse>> =>
    RunUsageSchema.parse(await runRequest("run-experience/usage", workspaceId)),
};

const eventTypes = [
  "created",
  "transition",
  "stage_started",
  "stage_completed",
  "stage_approved",
  "step_started",
  "step_completed",
  "step_failed",
  "planning_invalid",
  "text_attempt_folded",
  "shot_refused",
  "assembly_input_failed",
  "assembly_local_failure",
  "assembly_budget_hold",
  "assembly_failed",
  "render_reconciliation_required",
  "render_shutdown_confirmed",
  "shot_started",
  "shot_completed",
  "approved",
  "auto_approved",
  "human_rejected",
  "autonomy_selected",
  "autonomy_fallback",
  "reshoot_requested",
  "reshoot_replayed",
  "emergency_stop",
  "dispatch_reserved",
  "dispatch_released",
  "provider_dispatch",
  "provider_receipt",
  "billing_reconciled",
  "reconcile_required",
  "step_abandoned",
  "resumed",
  "publish_dry_run",
  "publishing_package_invalid",
  "media_completed",
  "media_intent",
  "provider_submitted",
  "text_evidence_recorded",
  "text_rejection_reconciled",
  "budget_estimated",
  "budget_paused",
  "fallback",
  "reedit_requested",
  "critic_packaged",
  "critic_assembly_invalidated",
];
export function usesRunProgressPolling(): boolean {
  return process.env.NEXT_PUBLIC_REELFURNACE_PROGRESS_POLLING === "1";
}

/** V3 emits named SSE events. Native EventSource reconnects using Last-Event-ID. */
export function watchRun(
  workspaceId: string,
  id: string,
  update: () => void,
  connection: (state: string) => void,
): () => void {
  if (usesRunProgressPolling()) return watchRunPolling(workspaceId, id, update, connection);
  const source = new EventSource(
    `/api/v1/runs/${id}/events?workspaceId=${encodeURIComponent(workspaceId)}`,
    { withCredentials: true },
  );
  let sequence = 0;
  const receive = (event: MessageEvent<string>): void => {
    const next = Number(event.lastEventId);
    if (!Number.isSafeInteger(next) || next <= sequence) return;
    sequence = next;
    update();
  };
  for (const type of eventTypes) source.addEventListener(type, receive as EventListener);
  source.onopen = (): void => connection("Live");
  source.onerror = (): void => connection("Reconnecting…");
  return (): void => source.close();
}
