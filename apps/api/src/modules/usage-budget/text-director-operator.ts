import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ConflictException } from "@nestjs/common";
import { z } from "zod";
import { json, type Database, type Transaction } from "../runs/runs.types.js";
import { lockTextAttempt, readTextAttempt } from "./text-attempt-store.js";
import { directorReaderRecord } from "./text-director-intent.js";
import { textSenderIdentity } from "./text-sender-identity.js";
import { validateAuditTime } from "./text-attempt-ops.js";

const label = z.string().trim().min(1).max(240);
const proofBase = z.strictObject({
  workspaceId: z.uuid(),
  attemptId: z.uuid(),
  armNonce: z.uuid(),
  dispatchKey: label,
  collectionId: z.uuid(),
  actor: label,
  reference: label,
  observedAt: z.iso.datetime({ offset: true }),
});
const proofSchema = z.discriminatedUnion("source", [
  proofBase.extend({ source: z.literal("supervisor-exit"), reader: textSenderIdentity }),
  proofBase.extend({ source: z.literal("drained-preview") }),
]);

/** DBA boundary: verify authoritative supervisor evidence offline before invoking. */
export async function recordDirectorReaderExit(db: Database, input: unknown): Promise<void> {
  const proof = proofSchema.parse(input);
  const { workspaceId, attemptId, collectionId, armNonce, dispatchKey } = proof;
  // Zod constructs the strict proof in schema key order, including the reader.
  const proofDigest = createHash("sha256").update(JSON.stringify(proof)).digest("hex");
  await db.$transaction(async (tx) => {
    const step = await lockTextAttempt(tx, workspaceId, attemptId);
    const state = await readTextAttempt(tx, step);
    if (
      step.key !== "media:text:director" ||
      step.idempotencyKey !== dispatchKey ||
      state?.armNonce !== armNonce
    )
      throw new ConflictException(
        "Director exit proof does not match the original accepted attempt",
      );
    if (await isProofReplay(tx, proof, step.runId, proofDigest)) return;
    const where = { workspaceId, attemptId, directorCollections: { has: collectionId } };
    const row = await tx.textRecoveryWork.findFirst({ where });
    if (!row) throw new ConflictException("Director collection is not awaiting exit proof");
    const records = z.record(z.string(), z.unknown()).parse(row.directorReaderIdentities);
    const record = directorReaderRecord.parse(records[collectionId] ?? {});
    if (record.supervisedExit) throw new ConflictException("Exact supervisor proof is unavailable");
    if (proof.source === "supervisor-exit") {
      if (!record.authorizedAt || !isDeepStrictEqual(record.reader, proof.reader))
        throw new ConflictException("Exit proof does not match the authorized reader process");
      validateAuditTime(proof.observedAt, new Date(record.authorizedAt));
    } else {
      if (record.reader)
        throw new ConflictException("Recorded reader requires exact supervisor exit proof");
      validateAuditTime(proof.observedAt, step.startedAt ?? step.createdAt);
    }
    const changed = await tx.$executeRaw`
      UPDATE text_recovery_work
      SET director_reader_identities = director_reader_identities || jsonb_build_object(
            ${collectionId}::text, ${JSON.stringify({ ...record, supervisedExit: true })}::jsonb),
          token = gen_random_uuid()
      WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${attemptId}::uuid
        AND ${collectionId}::uuid = ANY(director_collections)
    `;
    if (!changed) throw new ConflictException("Director collection is not awaiting exit proof");
    await tx.auditEvent.create({
      data: {
        workspaceId,
        correlationId: step.runId,
        action: "director.reader.exit-verified",
        category: "OPERATION",
        outcome: "SUCCESS",
        targetIds: json({ attemptId, collectionId }),
        metadata: json({
          proofDigest,
          source: proof.source,
          actor: proof.actor,
          reference: proof.reference,
          observedAt: proof.observedAt,
        }),
      },
    });
  });
}

async function isProofReplay(
  tx: Transaction,
  { workspaceId, attemptId, collectionId }: z.infer<typeof proofSchema>,
  runId: string,
  proofDigest: string,
): Promise<boolean> {
  const audited = await tx.auditEvent.findFirst({
    where: {
      workspaceId,
      correlationId: runId,
      action: "director.reader.exit-verified",
      targetIds: { equals: { attemptId, collectionId } },
    },
    select: { metadata: true },
  });
  if (audited) {
    if (
      z.object({ proofDigest: z.string() }).safeParse(audited.metadata).data?.proofDigest ===
      proofDigest
    )
      return true;
    throw new ConflictException("Exit proof does not match the recorded proof");
  }
  return false;
}
