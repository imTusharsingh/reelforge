import { Prisma } from "@reelforge/database";
import { decimalToMinor, isCurrencyCode } from "./usage-budget.money.js";
import {
  PRE_DISPATCH_ERROR_CODES,
  runStepCategory,
  type CostKind,
  type UsageCategoryValue,
} from "./usage-budget.types.js";

/**
 * M18-T01: read-only joins over the EXISTING M08 cost ledger (`provider_requests`). M18 never
 * records provider spend itself.
 *
 * Join paths (documented ledger gaps in STATUS.md):
 * - workspace / channel: `provider_requests.workspace_id` / `channel_id` directly.
 * - job (workflow run): a script call carries the M16 run correlation id, so
 *   `provider_requests.correlation_id = workflow_runs.correlation_id`; a scene-media call joins
 *   through `scene_generation_outputs.correlation_id` -> scene generation -> scene-media job, whose
 *   run is the M16 step with result_type SCENE_MEDIA_PACKAGE.
 * - video: ReelForge has no populated video id on the ledger; the script id is the video key.
 *   Scene-media rows reach it via scene_media_jobs.script_id, script rows via the run's SCRIPT step.
 * - category: the ledger has no provider kind column. Scene output kind wins; otherwise the
 *   capability/provider id is matched by keyword, else UNCATEGORIZED.
 *
 * Rows whose correlation id belongs to a live (RESERVED, unexpired) or COMMITTED M18 reservation
 * are excluded so a cost is never counted twice: the reservation carries it instead.
 */
export type LedgerRow = Readonly<{
  id: string;
  channelId: string | null;
  correlationId: string;
  providerId: string;
  capabilityId: string;
  status: string;
  errorCode: string | null;
  estimatedCost: string | null;
  actualCost: string | null;
  creditedMinor?: bigint;
  confirmedNonDispatch?: boolean;
  currency: string | null;
  createdAt: Date;
  stepKey?: string | null;
  videoRunId?: string | null;
  sceneKind: string | null;
  sceneMediaJobId: string | null;
  scriptId: string | null;
  workflowRunId: string | null;
}>;

export type LedgerFilter = Readonly<{
  workspaceId: string;
  now: Date;
  channelId?: string | null;
  from?: Date;
  to?: Date;
  scriptId?: string;
  workflowRunId?: string;
  providerRequestId?: string;
  videoRunId?: string;
  videoRunIds?: readonly string[];
}>;

type RawLedgerRow = {
  id: string;
  channel_id: string | null;
  correlation_id: string;
  provider_id: string;
  capability_id: string;
  status: string;
  error_code: string | null;
  estimated_cost: string | null;
  actual_cost: string | null;
  credited_minor: bigint;
  confirmed_non_dispatch: boolean;
  currency: string | null;
  created_at: Date | string;
  step_key: string | null;
  video_run_id: string | null;
  scene_kind: string | null;
  scene_media_job_id: string | null;
  script_id: string | null;
  workflow_run_id: string | null;
};

export type LedgerReader = {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
};

function ledgerConditions(filter: LedgerFilter): Prisma.Sql {
  const conditions: Prisma.Sql[] = [];
  if (filter.channelId !== undefined && filter.channelId !== null)
    conditions.push(Prisma.sql`ledger.channel_id = ${filter.channelId}`);
  if (filter.from !== undefined) conditions.push(Prisma.sql`ledger.created_at >= ${filter.from}`);
  if (filter.to !== undefined) conditions.push(Prisma.sql`ledger.created_at < ${filter.to}`);
  if (filter.scriptId !== undefined)
    conditions.push(Prisma.sql`ledger.script_id = ${filter.scriptId}`);
  if (filter.workflowRunId !== undefined)
    conditions.push(Prisma.sql`ledger.workflow_run_id = ${filter.workflowRunId}`);
  if (filter.videoRunId !== undefined)
    conditions.push(
      Prisma.sql`EXISTS (SELECT 1 FROM video_run_steps step WHERE step.workspace_id::text = ${filter.workspaceId} AND step.run_id::text = ${filter.videoRunId} AND step.id::text = ledger.correlation_id)`,
    );
  return conditions.length === 0
    ? Prisma.empty
    : Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}`;
}

// Only trust cancellation codes when their ledger metadata confirms a known non-dispatch.
export const confirmedNonDispatch = Prisma.sql`COALESCE(pr.response_metadata @> '{"dispatched":false,"costKnown":true}'::jsonb
  AND NOT (pr.response_metadata ? 'providerJobId'), false)`;

export const providerCreditMinor = Prisma.sql`(SELECT COALESCE(SUM(c.amount_minor), 0)::bigint
  FROM usage_adjustments c WHERE c.workspace_id = pr.workspace_id AND c.provider_request_id = pr.id
    AND c.currency = pr.currency AND c.channel_id IS NOT DISTINCT FROM pr.channel_id)`;

export async function readLedgerRows(db: LedgerReader, filter: LedgerFilter): Promise<LedgerRow[]> {
  if (filter.videoRunIds?.length === 0) return [];
  const where = ledgerConditions(filter);
  const batch = filter.videoRunIds
    ? Prisma.sql`AND step.run_id IN (${Prisma.join(filter.videoRunIds.map((id) => Prisma.sql`${id}::uuid`))})`
    : Prisma.empty;
  const rows = await db.$queryRaw<RawLedgerRow[]>(Prisma.sql`
    WITH ledger AS (
      SELECT pr.id::text AS id,
             pr.channel_id::text AS channel_id,
             pr.correlation_id::text AS correlation_id,
             pr.provider_id,
             pr.capability_id,
             pr.status::text AS status,
             pr.error_code,
             pr.estimated_cost::text AS estimated_cost,
             pr.actual_cost::text AS actual_cost,
             ${providerCreditMinor} AS credited_minor,
             ${confirmedNonDispatch} AS confirmed_non_dispatch,
             pr.currency,
             pr.created_at,
             step.key AS step_key,
             step.run_id::text AS video_run_id,
             scene.kind AS scene_kind,
             scene.job_id AS scene_media_job_id,
             COALESCE(scene.script_id, script_step.result_ref) AS script_id,
             COALESCE(run.id, scene_run.run_id) AS workflow_run_id
      FROM "provider_requests" pr
      LEFT JOIN video_run_steps step ON step.workspace_id = pr.workspace_id AND step.id = pr.correlation_id
      LEFT JOIN LATERAL (
        SELECT o.kind::text AS kind, g.job_id::text AS job_id, j.script_id::text AS script_id
        FROM "scene_generation_outputs" o
        JOIN "scene_generations" g ON g.workspace_id = o.workspace_id AND g.id = o.scene_generation_id
        JOIN "scene_media_jobs" j ON j.workspace_id = g.workspace_id AND j.id = g.job_id
        WHERE o.workspace_id = pr.workspace_id AND o.correlation_id = pr.correlation_id
        LIMIT 1
      ) scene ON TRUE
      LEFT JOIN LATERAL (
        SELECT r.id::text AS id
        FROM "workflow_runs" r
        WHERE r.workspace_id = pr.workspace_id AND r.correlation_id = pr.correlation_id
        LIMIT 1
      ) run ON TRUE
      LEFT JOIN LATERAL (
        SELECT s.run_id::text AS run_id
        FROM "workflow_steps" s
        WHERE s.workspace_id = pr.workspace_id
          AND s.result_type = 'SCENE_MEDIA_PACKAGE'
          AND s.result_ref = scene.job_id
        LIMIT 1
      ) scene_run ON TRUE
      LEFT JOIN LATERAL (
        SELECT s.result_ref
        FROM "workflow_steps" s
        WHERE s.workspace_id = pr.workspace_id
          AND s.run_id::text = run.id
          AND s.result_type = 'SCRIPT'
        LIMIT 1
      ) script_step ON TRUE
      WHERE pr.workspace_id = ${filter.workspaceId}::uuid
        ${batch}
        ${filter.providerRequestId ? Prisma.sql`AND pr.id = ${filter.providerRequestId}::uuid` : Prisma.empty}
        ${
          filter.providerRequestId
            ? Prisma.empty
            : Prisma.sql`AND NOT EXISTS (
          SELECT 1 FROM "usage_reservations" ur
          WHERE ur.workspace_id = pr.workspace_id
            AND ur.correlation_id = pr.correlation_id
            AND (ur.status = 'COMMITTED' OR (ur.status = 'RESERVED' AND ur.expires_at > ${filter.now}))
        )`
        }
    )
    SELECT * FROM ledger ${where}
    ORDER BY ledger.created_at ASC, ledger.id ASC`);
  return rows.map(toLedgerRow);
}

function toLedgerRow(row: RawLedgerRow): LedgerRow {
  return {
    id: row.id,
    channelId: row.channel_id,
    correlationId: row.correlation_id,
    providerId: row.provider_id,
    capabilityId: row.capability_id,
    status: row.status,
    errorCode: row.error_code,
    estimatedCost: row.estimated_cost,
    actualCost: row.actual_cost,
    creditedMinor: row.credited_minor,
    confirmedNonDispatch: row.confirmed_non_dispatch,
    currency: row.currency === null ? null : row.currency.trim().toUpperCase(),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    stepKey: row.step_key,
    videoRunId: row.video_run_id,
    sceneKind: row.scene_kind,
    sceneMediaJobId: row.scene_media_job_id,
    scriptId: row.script_id,
    workflowRunId: row.workflow_run_id,
  };
}

const KEYWORDS: ReadonlyArray<readonly [UsageCategoryValue, readonly string[]]> = [
  ["MUSIC", ["music"]],
  ["TTS", ["tts", "speech", "voice", "narration", "dialogue", "audio"]],
  ["IMAGE_MEDIA", ["image", "video", "media", "scene"]],
  ["RENDER", ["render", "ffmpeg", "compos"]],
  ["PUBLISH", ["publish", "upload", "youtube", "instagram"]],
  ["ANALYTICS_API", ["analytics", "metric"]],
  ["LLM", ["llm", "text", "chat", "completion", "script", "gpt"]],
];

export function categorize(
  row: Pick<LedgerRow, "stepKey" | "sceneKind" | "capabilityId" | "providerId">,
): UsageCategoryValue {
  if (row.stepKey) return runStepCategory(row.stepKey);
  if (row.sceneKind === "IMAGE" || row.sceneKind === "VIDEO") return "IMAGE_MEDIA";
  if (row.sceneKind === "NARRATION" || row.sceneKind === "DIALOGUE") return "TTS";
  const haystack = `${row.capabilityId} ${row.providerId}`.toLowerCase();
  for (const [category, words] of KEYWORDS)
    if (words.some((word) => haystack.includes(word))) return category;
  return "UNCATEGORIZED";
}

export type ClassifiedCost = Readonly<{
  kind: CostKind;
  /** Minor units in `currency`; null when the cost or currency is unknown. */
  amountMinor: bigint | null;
  currency: string | null;
}>;

// These are terminal outcomes from the media ledger writers. Transport ambiguity remains billable.
export function terminalMediaFailure(code: string | null): boolean {
  return code === "REFUSED" || code === "PROVIDER_JOB_FAILED" || code === "PROVIDER_INVALID_OUTPUT";
}

/**
 * Actual cost wins. A succeeded or still-pending call without an actual cost is charged at its
 * estimate (ESTIMATED). A call that failed after dispatch without an actual cost is charged at its
 * estimate too (FAILED_ESTIMATED, "failed, charged at estimate"): the provider may have billed it,
 * and M18 fails closed. Only a row M08 marked as provably never dispatched (an errorCode in
 * PRE_DISPATCH_ERROR_CODES) is skipped (NOT_DISPATCHED). A row with neither cost is UNKNOWN.
 */
export function classifyCost(
  row: Pick<
    LedgerRow,
    | "creditedMinor"
    | "status"
    | "errorCode"
    | "estimatedCost"
    | "actualCost"
    | "currency"
    | "confirmedNonDispatch"
  >,
): ClassifiedCost {
  const currency = row.currency !== null && isCurrencyCode(row.currency) ? row.currency : null;
  if (
    row.status === "FAILED" &&
    (row.actualCost === null || new Prisma.Decimal(row.actualCost).isZero()) &&
    row.errorCode !== null &&
    (PRE_DISPATCH_ERROR_CODES.includes(row.errorCode) ||
      (row.confirmedNonDispatch &&
        row.actualCost !== null &&
        ["CRITIC_SUPERSEDED", "CRITIC_REJECTED", "RUN_CANCELED", "OPERATOR_ABANDONED"].includes(
          row.errorCode,
        )))
  )
    return { kind: "NOT_DISPATCHED", amountMinor: null, currency };
  if (row.actualCost !== null)
    return {
      kind: "ACTUAL",
      amountMinor: currency === null ? null : decimalToMinor(row.actualCost, currency),
      currency,
    };
  if (row.errorCode === "OPERATOR_ABANDONED" || row.errorCode === "RUN_CANCELED")
    return { kind: "UNKNOWN", amountMinor: null, currency };
  if (row.estimatedCost === null) return { kind: "UNKNOWN", amountMinor: null, currency };
  const pending = row.status === "FAILED" && row.errorCode === "PENDING";
  const failed = row.status === "FAILED" && !pending;
  const gross = currency === null ? null : decimalToMinor(row.estimatedCost, currency);
  const credited =
    row.status === "SUCCEEDED" || (failed && terminalMediaFailure(row.errorCode))
      ? (row.creditedMinor ?? 0n)
      : 0n;
  return {
    kind: row.status === "SUCCEEDED" || pending ? "ESTIMATED" : "FAILED_ESTIMATED",
    amountMinor: gross === null ? null : gross > credited ? gross - credited : 0n,
    currency,
  };
}
