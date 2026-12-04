import { isDeepStrictEqual } from "node:util";
import { ConflictException, Logger, NotFoundException } from "@nestjs/common";
import { isDefinitiveProviderRejection } from "@reelforge/ai-providers";
import type { RunsArtifacts } from "../runs/runs.artifacts.js";
import { z } from "zod";
import { StorageObjectNotFoundError } from "../asset/storage/storage.port.js";
import type { MediaAccess } from "../scene-media/media-access.js";
import type { Context, Json, Step, Transaction } from "../runs/runs.types.js";
import {
  appendTextEvidence,
  lockTextAttempt,
  readTextAttempt,
  type TextAttemptState,
} from "./text-attempt-store.js";
import { foldTextAttempt } from "./text-attempt-fold.js";
import { maybeCompleteTextCancellation } from "./text-attempt-cancel.js";
import {
  authorizeDirectorCollection,
  finishDirectorCollection,
  startDirectorCollection,
} from "./text-director-intent.js";

const observationSchema = z.object({
  kind: z.enum([
    "NOT_DISPATCHED",
    "SENT_EVIDENCE",
    "REJECTED",
    "DIRECTOR_ACCEPTED",
    "SUCCEEDED",
    "DIRECTOR_ENDED",
    "DIRECTOR_UNREADABLE",
    "SENDER_RETIRED",
  ]),
  data: z.record(z.string(), z.json()),
});
export type TextObservation = { kind: z.infer<typeof observationSchema.shape.kind>; data: Json };
const kinds = observationSchema.shape.kind.options;
const logger = new Logger("TextAttemptRecovery");

export async function deliverTextObservation(
  access: MediaAccess,
  context: Context,
  step: Step,
  nonce: string,
  observation: TextObservation,
): Promise<boolean> {
  try {
    await ingest(access, context, step, nonce, observation);
  } catch (error) {
    if (invalidObservation(error) || error instanceof NotFoundException) throw error;
    await spoolTextObservation(access, context, step, nonce, observation);
    return false;
  }
  await applyTextObservation(access, context, step).catch(() => undefined);
  return true;
}

type DirectorObserver = (event: TextObservation) => Promise<boolean>;

export async function withDirectorCollection<T>(
  access: MediaAccess,
  context: Context,
  step: Step,
  nonce: string,
  collect: (observe: DirectorObserver, authorizeRead: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const db = access.runs.store.db;
  const collectionId = await startDirectorCollection(db, context, step, nonce);
  let needsRecovery = false;
  let canSpool = false;
  const authorize = async (): Promise<void> => {
    await authorizeDirectorCollection(db, context, step, nonce, collectionId);
    canSpool = true;
  };
  try {
    return await collect(async (event) => {
      if (!canSpool && event.kind !== "DIRECTOR_UNREADABLE")
        throw new Error("Director read was not authorized");
      needsRecovery = true;
      const key = directorSpoolKey(step.id, nonce, collectionId);
      // Store a complete copy before risking an interrupted database ingest.
      // This key belongs to a committed intent, not an after-write wake.
      const backedUp =
        event.kind !== "DIRECTOR_UNREADABLE" &&
        (await access.artifacts
          .writeTextSpool(context, key, Buffer.from(JSON.stringify(event)))
          .then(
            () => true,
            () => false,
          ));
      try {
        await ingest(access, context, step, nonce, event);
      } catch (error) {
        if (invalidObservation(error) || error instanceof NotFoundException) {
          needsRecovery = false;
          if (backedUp)
            await access.artifacts.quarantineTextSpool(
              context,
              key,
              Buffer.from(JSON.stringify(event)),
            );
          throw error;
        }
        if (backedUp) return false;
        // No output is at risk on an unreadable result; the accepted ID remains held.
        if (event.kind === "DIRECTOR_UNREADABLE") needsRecovery = false;
        throw error;
      }
      needsRecovery = false;
      await applyTextObservation(access, context, step).catch(() => undefined);
      return true;
    }, authorize);
  } finally {
    if (!needsRecovery)
      await finishDirectorCollection(db, context, step, collectionId).catch((error: unknown) =>
        reportSweepFailure(step.id, error),
      );
  }
}

export async function recoverDirectorCollectionSpool(
  access: MediaAccess,
  context: Context,
  step: Step,
  state: TextAttemptState,
  collections: readonly string[],
): Promise<boolean> {
  if (!collections.length || !state.armNonce) return false;
  let pending = false;
  for (const collectionId of collections) {
    const key = directorSpoolKey(step.id, state.armNonce, collectionId);
    if (
      state.phase === "SUCCEEDED" ||
      (await importSpoolObject(access, context, step, state.armNonce, key, directorSpoolKinds))
    ) {
      await finishDirectorCollection(access.runs.store.db, context, step, collectionId);
    } else pending = true;
  }
  return pending;
}

const directorSpoolKinds = ["SUCCEEDED", "DIRECTOR_ENDED"] as const;
const directorSpoolKey = (stepId: string, nonce: string, collectionId: string): string =>
  `runs/text-evidence/${stepId}/${nonce}/collections/${collectionId}.json`;

export function spoolTextObservation(
  access: MediaAccess,
  context: Context,
  step: Step,
  nonce: string,
  observation: TextObservation,
): Promise<void> {
  return access.artifacts.writeTextSpool(
    context,
    spoolKey(step.id, nonce, observation.kind),
    Buffer.from(JSON.stringify(observation)),
    true,
  );
}

async function ingest(
  access: MediaAccess,
  context: Context,
  step: Step,
  nonce: string,
  { kind, data }: TextObservation,
): Promise<void> {
  await access.runs.store.db.$transaction(async (tx) => {
    const current = await lockTextAttempt(tx, context.workspaceId, step.id);
    if (current.idempotencyKey !== step.idempotencyKey)
      throw new ConflictException("Text observation does not match its dispatch key");
    const state = await readTextAttempt(tx, current);
    if (kind === "NOT_DISPATCHED") return appendSurrender(tx, current, state, nonce, data);
    if (state?.armNonce !== nonce)
      throw new ConflictException("Text observation does not match its arm");
    if (
      kind === "DIRECTOR_ACCEPTED" ||
      kind === "DIRECTOR_ENDED" ||
      kind === "DIRECTOR_UNREADABLE"
    ) {
      if (current.key !== "media:text:director")
        throw new ConflictException("Background evidence is only for the director");
      if (kind !== "DIRECTOR_ACCEPTED" && !state.directorAccepted)
        throw new Error("Director acceptance delivery pending");
    }
    if (kind === "REJECTED") {
      const detail = z.object({ httpStatus: z.int(), code: z.string() }).parse(data);
      if (!isDefinitiveProviderRejection(detail.httpStatus, detail.code))
        throw new ConflictException("Response does not prove definitive rejection");
    }
    if (kind === "SENDER_RETIRED") {
      const { after } = z
        .object({ after: z.enum(["SUCCEEDED", "REJECTED", "DIRECTOR_ACCEPTED"]).optional() })
        .parse(data);
      if (
        after &&
        !(await tx.textAttemptEvidence.findFirst({
          where: {
            workspaceId: context.workspaceId,
            attemptId: step.id,
            eventKey: observationKey(nonce, after),
          },
        }))
      )
        throw new Error("Terminal delivery pending");
    }
    await appendTextEvidence(tx, current, {
      kind,
      nonce,
      data,
      eventKey: observationKey(nonce, kind),
    });
  });
}

async function appendSurrender(
  tx: Transaction,
  step: Step,
  state: TextAttemptState | null,
  nonce: string,
  data: Json,
): Promise<void> {
  const surrender = z
    .object({
      dispatchKey: z.literal(step.idempotencyKey),
      source: z.literal("sender"),
      senderNonce: z.uuid(),
    })
    .parse(data);
  if (!state || (nonce !== "prepared" && surrender.senderNonce !== nonce))
    throw new ConflictException("Invalid text surrender");
  if (state.armNonce && (state.armNonce !== nonce || state.armNonce !== surrender.senderNonce))
    return; // An unacknowledged or duplicate invocation cannot surrender someone else's arm.
  if (state.phase === "NOT_DISPATCHED") return;
  await appendTextEvidence(tx, step, {
    kind: "NOT_DISPATCHED",
    ...(state.armNonce && { nonce }),
    eventKey: state.armNonce ? observationKey(nonce, "NOT_DISPATCHED") : "close-prepared",
    data,
  });
}

export async function applyTextObservation(
  access: MediaAccess,
  context: Context,
  step: Step,
): Promise<TextAttemptState> {
  const state = await access.runs.store.db.$transaction(async (tx) => {
    await lockTextAttempt(tx, context.workspaceId, step.id);
    return foldTextAttempt(tx, context, step.id);
  });
  await maybeCompleteTextCancellation(access.runs, context, step.runId);
  return state;
}

export async function importArmSpool(
  access: MediaAccess,
  context: Context,
  step: Step,
  nonce: string,
  probe: readonly TextObservation["kind"][] = kinds,
): Promise<void> {
  const db = access.runs.store.db;
  const rows = await db.textAttemptEvidence.findMany({
    where: { workspaceId: context.workspaceId, attemptId: step.id },
    orderBy: { sequence: "asc" },
  });
  for (const kind of probe) {
    const recorded = rows.find(
      (row) => row.nonce === nonce && row.eventKey === observationKey(nonce, kind),
    );
    if (recorded) continue;
    const key = spoolKey(step.id, nonce, kind);
    await importSpoolObject(access, context, step, nonce, key, [kind]);
  }
}

async function importSpoolObject(
  access: MediaAccess,
  context: Context,
  step: Step,
  nonce: string,
  key: string,
  expected: readonly TextObservation["kind"][],
): Promise<boolean> {
  const bytes = await access.artifacts.readTextSpool(context, key).catch((error: unknown) => {
    if (error instanceof StorageObjectNotFoundError) return null;
    throw error;
  });
  if (!bytes) return false;
  try {
    const observation = observationSchema.parse(JSON.parse(bytes.toString("utf8")));
    if (!expected.includes(observation.kind))
      throw new ConflictException("Text spool has a mismatched kind");
    await ingest(access, context, step, nonce, observation);
  } catch (error) {
    if (error instanceof SyntaxError) {
      // An incomplete file still vetoes owner settlement.
      reportSweepFailure(step.id, error);
      return false;
    }
    if (!invalidObservation(error)) throw error;
    await access.artifacts.quarantineTextSpool(context, key, bytes);
    logger.warn(`Quarantined invalid text evidence for attempt ${step.id}`);
  }
  return true;
}

const observationKey = (nonce: string, kind: TextObservation["kind"]): string =>
  `observation:${nonce}:${kind}`;
const spoolKey = (stepId: string, nonce: string, kind: TextObservation["kind"]): string =>
  `runs/text-evidence/${stepId}/${nonce}/${kind}.json`;

export async function hasPendingTextOutcome(
  tx: Transaction,
  artifacts: RunsArtifacts,
  context: Context,
  step: Step,
  nonce: string,
): Promise<boolean> {
  if (nonce.startsWith("legacy:")) return false;
  if (
    await tx.textRecoveryWork.count({
      where: {
        workspaceId: context.workspaceId,
        attemptId: step.id,
        directorCollections: { isEmpty: false },
      },
    })
  )
    return true;
  for (const kind of ["SUCCEEDED", "REJECTED", "DIRECTOR_ACCEPTED"] as const) {
    try {
      const bytes = await artifacts.readTextSpool(context, spoolKey(step.id, nonce, kind));
      const identity = { workspaceId: context.workspaceId, attemptId: step.id };
      const [event, projection] = await Promise.all([
        tx.textAttemptEvidence.findFirst({
          where: { ...identity, nonce, kind, eventKey: observationKey(nonce, kind) },
        }),
        tx.textAttemptProjection.findUnique({ where: { workspaceId_attemptId: identity } }),
      ]);
      let saved: unknown;
      try {
        saved = JSON.parse(bytes.toString("utf8"));
      } catch {
        return true;
      }
      if (
        !event ||
        !projection ||
        projection.appliedSequence < event.sequence ||
        !isDeepStrictEqual(saved, { kind, data: event.data })
      )
        return true;
    } catch (error) {
      if (!(error instanceof StorageObjectNotFoundError)) throw error;
    }
  }
  return false;
}

function invalidObservation(error: unknown): boolean {
  return (
    error instanceof ConflictException ||
    error instanceof z.ZodError ||
    error instanceof SyntaxError
  );
}
export function reportSweepFailure(attemptId: string, error: unknown): void {
  if (!(error instanceof NotFoundException))
    logger.warn(`Text evidence recovery deferred for attempt ${attemptId}`);
}
