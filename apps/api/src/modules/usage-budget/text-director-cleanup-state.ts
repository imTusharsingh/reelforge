import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Context, Database, Step } from "../runs/runs.types.js";

const cleanupState = z.object({
  disposition: z.enum(["control-only", "possible-result"]),
  failures: z.number().int().nonnegative(),
  parked: z.boolean(),
  generation: z.uuid().optional(),
});
const cleanupRecord = z.object({ cleanup: cleanupState });
const maxCleanupFailures = 3;

export type DirectorCleanupState = z.infer<typeof cleanupState>;
export type DirectorCleanupDisposition = DirectorCleanupState["disposition"];

export function initialDirectorCleanup(
  disposition: DirectorCleanupDisposition,
): DirectorCleanupState {
  return { disposition, failures: 0, parked: false };
}

export function readDirectorCleanup(id: string, metadata: unknown): DirectorCleanupState {
  const record = directorMetadata(id, metadata);
  // Before disposition was recorded, an authorized collection could have issued a PUT.
  return cleanupRecord.safeParse(record).data?.cleanup ?? initialDirectorCleanup("possible-result");
}

export function directorMetadata(id: string, metadata: unknown): unknown {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  return Object.getOwnPropertyDescriptor(metadata, id)?.value;
}

export async function recordDirectorCleanupFailure(
  db: Database,
  { workspaceId }: Context,
  step: Step,
  id: string,
  state: DirectorCleanupState,
  error: unknown,
): Promise<void> {
  const failures = state.failures + 1;
  const parked = denied(error) || failures >= maxCleanupFailures;
  const next = { ...state, failures, parked };
  // Retain the durable disposition and count. Do not let a stale failure undo an
  // explicit retry, or let concurrent probes consume multiple retries in one pass.
  await db.$executeRaw`
    UPDATE text_recovery_work
       SET director_reader_identities = jsonb_set(director_reader_identities, ARRAY[${id}::text],
             jsonb_build_object('cleanup', ${JSON.stringify(next)}::jsonb))
     WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${step.id}::uuid
       AND ${id}::uuid = ANY(director_collection_cleanup)
       AND coalesce(director_reader_identities -> ${id}::text -> 'cleanup' ->> 'failures', '0') = ${String(state.failures)}
       AND (director_reader_identities -> ${id}::text -> 'cleanup' ->> 'generation')
             IS NOT DISTINCT FROM ${state.generation ?? null}::text
       AND director_reader_identities -> ${id}::text -> 'cleanup' ->> 'parked' IS DISTINCT FROM 'true'
  `;
}

function denied(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (
    "name" in error &&
    (error.name === "AccessDenied" ||
      error.name === "AccessDeniedException" ||
      error.name === "Forbidden")
  )
    return true;
  if ("code" in error && (error.code === "EACCES" || error.code === "EPERM")) return true;
  const metadata = "$metadata" in error ? error.$metadata : null;
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    "httpStatusCode" in metadata &&
    metadata.httpStatusCode === 403
  );
}

/** Explicit inventory can wake an exact cleanup even if neither copy exists. */
export async function wakeDirectorCleanup(
  db: Database,
  workspaceId: string,
  attemptId: string,
  id: string,
): Promise<boolean> {
  const generation = randomUUID();
  const updated = await db.$executeRaw`
    UPDATE text_recovery_work
       SET director_reader_identities = jsonb_set(director_reader_identities, ARRAY[${id}::text, 'cleanup'],
             (director_reader_identities -> ${id}::text -> 'cleanup')
             || jsonb_build_object('parked', false, 'failures', 0, 'generation', ${generation}::text)),
           token = gen_random_uuid(), last_probed_at = 'epoch'
     WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${attemptId}::uuid
       AND ${id}::uuid = ANY(director_collection_cleanup)
       AND director_reader_identities -> ${id}::text -> 'cleanup' ->> 'parked' = 'true'
  `;
  return updated === 1;
}

/** The row token guards against lost wakes for another reader, sender, or observation. */
export async function parkIdleDirectorWork(
  db: Database,
  { workspaceId, attemptId, token }: { workspaceId: string; attemptId: string; token: string },
): Promise<void> {
  await db.$executeRaw`
    UPDATE text_recovery_work
       SET dormant = true
     WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${attemptId}::uuid
       AND token = ${token}::uuid AND NOT dormant AND NOT has_spool
       AND cardinality(prepared_director_collections) = 0
       AND cardinality(director_collections) + cardinality(director_collection_cleanup) > 0
       AND NOT EXISTS (SELECT FROM unnest(director_collections) AS reader_id
             WHERE director_reader_identities -> reader_id::text ->> 'lateReceiptOnly' IS DISTINCT FROM 'true'
                OR director_reader_identities -> reader_id::text ? 'retryAt')
       AND NOT EXISTS (SELECT FROM unnest(director_collection_cleanup) AS cleanup_id
             WHERE director_reader_identities -> cleanup_id::text -> 'cleanup' ->> 'parked'
                    IS DISTINCT FROM 'true')
  `;
}
