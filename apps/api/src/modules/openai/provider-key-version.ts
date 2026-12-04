import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@reelforge/database";

const idSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const pinsSchema = z.object({ gemini: idSchema, xai: idSchema.nullable() }).strict();
export type ProviderKeyPins = z.infer<typeof pinsSchema>;
type KeyRow = Pick<
  Prisma.ProviderKeyGetPayload<object>,
  "workspaceId" | "providerId" | "ciphertext" | "nonce" | "tag" | "keyVersion"
>;

export async function retainKey(tx: Prisma.TransactionClient, row: KeyRow): Promise<string> {
  const { workspaceId, providerId, ciphertext, nonce, tag, keyVersion } = row;
  // Hash randomized encrypted bytes, never the plaintext credential.
  const id = createHash("sha256")
    .update(JSON.stringify([workspaceId, providerId, ciphertext, nonce, tag, keyVersion]))
    .digest("hex");
  // An insert with ON CONFLICT DO NOTHING is safe when two runs pin the same version at once.
  await tx.providerKeyVersion.createMany({
    data: { workspaceId, providerId, id, ciphertext, nonce, tag, keyVersion },
    skipDuplicates: true,
  });
  return id;
}

/** Serialize pruning with the entire run/pin transaction, including reuse of an existing version. */
export async function lockKeyPins(
  tx: Prisma.TransactionClient,
  workspaceId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"provider-key-pins:" + workspaceId}, 0))`;
}

export async function reclaimProviderKeys(
  db: import("../identity/identity.types.js").Database,
  workspaceId: string,
): Promise<void> {
  await db.$transaction(async (tx) => {
    await lockKeyPins(tx, workspaceId);
    await tx.$executeRaw`
      DELETE FROM provider_key_versions v WHERE v.workspace_id = ${workspaceId}::uuid
      AND NOT EXISTS (SELECT 1 FROM provider_keys k WHERE k.workspace_id=v.workspace_id
        AND k.provider_id=v.provider_id AND k.ciphertext=v.ciphertext AND k.nonce=v.nonce AND k.tag=v.tag)
      AND NOT EXISTS (SELECT 1 FROM video_runs r WHERE r.workspace_id=v.workspace_id
        AND r.input_snapshot->'providerKeyPins'->>v.provider_id = v.id
        AND (r.state NOT IN ('CANCELED','FAILED','PUBLISHED','LEARNING')
          -- A paid narration timing failure can resume on the original pinned provider.
          -- Keep the pin until the latest full source expires or the run leaves this state.
          OR (r.state='FAILED' AND r.pause_reason IN ('NARRATION_TOO_SHORT','NARRATION_TOO_LONG')
            AND EXISTS (
              SELECT 1 FROM video_run_steps n
              WHERE n.run_id=r.id AND n.key='media:narration' AND n.state='SUCCEEDED'
                AND n.input->'spec'->'fullAudio' = 'true'::jsonb
                AND n.provider_job_id IS NOT NULL
                AND n.output->'result'->'receipt'->>'providerJobId' = n.provider_job_id
                AND n.output->'result'->'artifact'->>'kind' = 'narration'
                AND CASE
                  WHEN n.output->'result'->'artifact'->'expiresAt' = 'null'::jsonb THEN true
                  WHEN pg_input_is_valid(n.output->'result'->'artifact'->>'expiresAt', 'timestamptz')
                    THEN (n.output->'result'->'artifact'->>'expiresAt')::timestamptz > clock_timestamp()
                  ELSE false END
                AND NOT EXISTS (SELECT 1 FROM video_run_steps newer
                  WHERE newer.run_id=n.run_id AND newer.key=n.key AND newer.attempt>n.attempt)))
          OR EXISTS (SELECT 1 FROM budget_envelopes b WHERE b.run_id=r.id AND b.reserved_minor>0)
          OR EXISTS (SELECT 1 FROM video_run_steps s WHERE s.run_id=r.id AND (
            (s.state IN ('RUNNING','WAITING_EXTERNAL') AND (s.provider_job_id IS NOT NULL OR s.key LIKE 'media:%' OR s.key LIKE 'shot-%')
              AND NOT EXISTS (
                SELECT 1 FROM text_attempt_projections p JOIN text_attempt_evidence e USING (workspace_id, attempt_id)
                WHERE p.workspace_id=r.workspace_id AND p.attempt_id=s.id AND p.reserved_minor=0
                  AND e.sequence<=p.applied_sequence AND e.kind IN ('SUCCEEDED','REJECTED','NOT_DISPATCHED','OWNER_CONFIRMED')
                  AND (e.kind='NOT_DISPATCHED' OR EXISTS (SELECT 1 FROM text_attempt_evidence retired
                    WHERE retired.attempt_id=s.id AND retired.kind='SENDER_RETIRED' AND retired.sequence<=p.applied_sequence))))
            OR s.output->'pendingRefusalBill'->>'code' = 'PENDING_RECEIPT_CORRECTION' OR s.error->>'code' = 'PENDING_RECEIPT_CORRECTION'
            OR EXISTS (SELECT 1 FROM usage_reservations u WHERE u.workspace_id=r.workspace_id AND u.correlation_id=s.id AND u.status='RESERVED')
            OR EXISTS (SELECT 1 FROM text_attempt_projections p WHERE p.workspace_id=r.workspace_id AND p.attempt_id=s.id AND p.reserved_minor>0)))))
    `;
  });
}

export function runProviderKeyPins(snapshot: unknown): ProviderKeyPins | undefined {
  if (!snapshot || typeof snapshot !== "object" || !("providerKeyPins" in snapshot))
    return undefined; // Pre-upgrade runs must be drained before changing their credentials.
  return pinsSchema.parse(snapshot.providerKeyPins);
}
