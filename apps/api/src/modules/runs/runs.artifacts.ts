import { writeImmutableRenderObject } from "../../render-task/render-task.js";
import { verifyStagedRender } from "../../render-task/render-task-result.js";
import { readRenderCompletion, verifyStoppedRender } from "../../render-task/stored-render-task.js";
import { refreshAssemblyManifests } from "../composition/assembly-manifest-refresh.js";
import {
  deliveryChunkHashes,
  maxDeliveryBytes,
  readMediaBody,
  type MediaResponseOptions,
} from "../asset/content-delivery.js";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
} from "@nestjs/common";
import { z } from "zod";
import { STORAGE_PORT, type StoragePort } from "../asset/storage/storage.port.js";
import {
  ArtifactSchema,
  RECOVERY_PRINCIPAL,
  type Artifact,
  type Context,
  type Step,
} from "./runs.types.js";
import { verifyLargeLegacyArtifact, type VerifiedArtifactFile } from "./legacy-artifact.js";
import { runArtifactSigningKey } from "./run-artifact-signing.js";
import { RunsStore } from "./runs.store.js";

const signedLinkTtlMs = 5 * 60_000;
const replicaClockSkewMs = 5_000;

@Injectable()
export class RunsArtifacts {
  private readonly signingKey = runArtifactSigningKey();
  public constructor(
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    private readonly store: RunsStore,
  ) {}
  public async hasVerifiedRenderCompletion(
    scope: Parameters<typeof verifyStoppedRender>[1],
    recoverStaged = false,
    allowPendingBackup = true,
  ): Promise<boolean> {
    if (recoverStaged) return verifyStoppedRender(this.storage, scope, allowPendingBackup);
    const completion = await readRenderCompletion(this.storage, scope);
    if (!completion) return false;
    await verifyStagedRender(this.storage, scope, completion);
    return true;
  }
  public async put(
    context: Context,
    kind: Artifact["kind"],
    body: Buffer,
    contentType: string,
    immutable = false,
  ): Promise<Artifact> {
    return this.storeArtifact(
      context,
      kind,
      body,
      contentType,
      kind === "final" || kind === "manifest",
      immutable,
    );
  }
  public async putCover(context: Context, body: Buffer, immutable = false): Promise<Artifact> {
    // Keep the persisted descriptor readable by older API replicas during rollout.
    return this.storeArtifact(context, "refs", body, "image/jpeg", true, immutable);
  }
  private async storeArtifact(
    context: Context,
    kind: Artifact["kind"],
    body: Buffer,
    contentType: string,
    permanent: boolean,
    immutable: boolean,
  ): Promise<Artifact> {
    if (body.byteLength > maxDeliveryBytes)
      throw new PayloadTooLargeException("Run artifact exceeds 128 MiB");
    const checksumSha256 = createHash("sha256").update(body).digest("hex");
    // Distinct retention namespaces prevent draft cleanup deleting a final with identical bytes.
    const expiresAt = permanent ? null : new Date(Date.now() + 14 * 86400000).toISOString();
    const objectKey = `runs/${permanent ? "permanent" : `draft/${Date.parse(expiresAt!)}`}/${checksumSha256}`;
    const artifact = ArtifactSchema.parse({
      kind,
      checksumSha256,
      objectKey,
      contentType,
      byteSize: body.length,
      deliveryChunkHashes: deliveryChunkHashes(body),
      expiresAt,
    });
    if (immutable) {
      if (!permanent) throw new Error("Immutable assembly output must be permanent");
      await writeImmutableRenderObject(
        this.storage,
        context.workspaceId,
        objectKey,
        body,
        contentType,
        checksumSha256,
      );
      return artifact;
    }
    await this.storage.putObject({
      workspaceId: context.workspaceId,
      objectKey,
      body,
      contentType,
    });
    return artifact;
  }
  public async writeTextSpool(
    context: Context,
    objectKey: string,
    body: Buffer,
    activeSender = false,
    ifAbsent = false,
  ): Promise<void> {
    await this.storage.putObject({
      workspaceId: context.workspaceId,
      objectKey,
      body,
      contentType: "application/json",
      ifAbsent,
    });
    const attemptId = /^runs\/text-evidence\/([^/]+)\/[^/]+\/[A-Z_]+\.json$/u.exec(objectKey)?.[1];
    if (attemptId && z.uuid().safeParse(attemptId).success) {
      // Every active sender already has a transactional wake. Also wake a retired arm
      // when independently recovered evidence is delivered after owner settlement.
      const token = randomUUID();
      await this.store.db.textRecoveryWork
        .upsert({
          where: { workspaceId_attemptId: { workspaceId: context.workspaceId, attemptId } },
          create: { workspaceId: context.workspaceId, attemptId, token, hasSpool: true },
          update: { token, hasSpool: true },
        })
        .catch((error: unknown) => {
          // A committed arm stays indexed until both its outcome and retirement are folded.
          if (!activeSender) throw error;
        });
    }
  }
  public async retireDirectorTextSpool(context: Context, objectKey: string): Promise<void> {
    const input = { workspaceId: context.workspaceId, objectKey };
    if (this.storage.retireDirectorCopy) await this.storage.retireDirectorCopy(input);
    else await this.storage.deleteObject(input);
  }
  public readTextSpool(context: Context, objectKey: string): Promise<Buffer> {
    return this.storage.getObject({ workspaceId: context.workspaceId, objectKey });
  }
  public async quarantineTextSpool(
    context: Context,
    objectKey: string,
    body: Buffer,
  ): Promise<void> {
    const digest = createHash("sha256").update(body).digest("hex");
    await this.writeTextSpool(
      context,
      objectKey.replace(/\.json$/, `.quarantine-${digest}.json`),
      body,
    );
    await this.storage.deleteObject({ workspaceId: context.workspaceId, objectKey });
  }
  public sign(context: Context, runId: string, stepId: string, artifact: Artifact): string {
    const expires = Date.now() + signedLinkTtlMs;
    const path = `/api/v1/runs/${runId}/artifacts/${stepId}/${artifact.checksumSha256}`;
    const signature = this.mac(`${context.workspaceId}:${path}:${expires}`);
    return `${path}?workspaceId=${context.workspaceId}&expires=${expires}&signature=${signature}`;
  }
  public async get(
    context: Context,
    runId: string,
    stepId: string,
    checksum: string,
    expires: number,
    signature: string,
    options: MediaResponseOptions = {},
  ): Promise<{
    body: Buffer;
    bodyOffset: number | undefined;
    contentType: string;
    byteSize: number;
    file?: VerifiedArtifactFile;
    redirectUrl?: string;
  }> {
    this.assertSignature(context, runId, stepId, checksum, expires, signature);
    await this.store.get(context, runId);
    const step = await this.deliveryStep(context, runId, stepId, checksum);
    const artifacts = this.forStep(step);
    const artifact = artifacts.find((item) => item.checksumSha256 === checksum);
    if (!artifact || (artifact.expiresAt && Date.parse(artifact.expiresAt) < Date.now()))
      throw new NotFoundException("Artifact unavailable");
    const redirectUrl = await this.directDelivery(context, artifact, expires, options);
    if (redirectUrl)
      return {
        redirectUrl,
        body: Buffer.alloc(0),
        bodyOffset: undefined,
        contentType: artifact.contentType,
        byteSize: artifact.byteSize,
      };
    if (artifact.byteSize > maxDeliveryBytes) return this.getHistorical(context, artifact, options);
    const { body, bodyOffset, legacyHashes } = await readMediaBody(
      {
        storage: this.storage,
        workspaceId: context.workspaceId,
        objectKey: artifact.objectKey,
        byteSize: artifact.byteSize,
        checksumSha256: checksum,
        label: "Artifact",
      },
      options,
      artifact.deliveryChunkHashes,
    );
    if (legacyHashes && step)
      await this.indexLegacy(context, step, artifacts, artifact, legacyHashes);
    const { contentType, byteSize } = artifact;
    return { body, bodyOffset, contentType, byteSize };
  }
  private assertSignature(
    context: Context,
    runId: string,
    stepId: string,
    checksum: string,
    expires: number,
    signature: string,
  ): void {
    const path = `/api/v1/runs/${runId}/artifacts/${stepId}/${checksum}`;
    const expected = this.mac(`${context.workspaceId}:${path}:${expires}`);
    const now = Date.now();
    if (
      !Number.isSafeInteger(expires) ||
      expires < now ||
      expires > now + signedLinkTtlMs + replicaClockSkewMs ||
      !/^[a-f0-9]{64}$/u.test(signature) ||
      !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    )
      throw new ForbiddenException("Invalid artifact signature");
  }

  private async directDelivery(
    context: Context,
    artifact: Artifact,
    expires: number,
    options: MediaResponseOptions,
  ): Promise<string | undefined> {
    if (
      !options.allowStorageRedirect ||
      options.head ||
      options.ifRangeHeader ||
      artifact.kind !== "final" ||
      artifact.contentType !== "video/mp4"
    )
      return;
    const validTo = Math.min(
      expires,
      artifact.expiresAt ? Date.parse(artifact.expiresAt) : expires,
    );
    const expiresInSeconds = Math.min(60, Math.floor((validTo - Date.now()) / 1000));
    if (expiresInSeconds < 1) return;
    // A storage-side metadata/signing failure falls back to the existing verified body path.
    return this.storage
      .signedVersionedDownload?.({
        workspaceId: context.workspaceId,
        objectKey: artifact.objectKey,
        checksumSha256: artifact.checksumSha256,
        byteSize: artifact.byteSize,
        expiresInSeconds,
      })
      .catch(() => undefined);
  }

  private async deliveryStep(
    context: Context,
    runId: string,
    stepId: string,
    checksum: string,
  ): Promise<Step | null> {
    const readStep = (): Promise<Step | null> =>
      this.store.scoped(context).videoRunStep.findFirst({ where: { id: stepId, runId } });
    let step = await readStep();
    if (
      this.descriptors(step?.output).some(
        (item) => item.kind === "manifest" && item.checksumSha256 === checksum,
      )
    ) {
      await this.refreshManifests(context, runId);
      step = await readStep();
    }
    return step;
  }
  private async getHistorical(
    context: Context,
    artifact: Artifact,
    options: MediaResponseOptions,
  ): ReturnType<RunsArtifacts["get"]> {
    const file = await verifyLargeLegacyArtifact(
      this.storage,
      context.workspaceId,
      artifact,
      options,
    );
    return {
      byteSize: artifact.byteSize,
      contentType: artifact.contentType,
      body: Buffer.alloc(0),
      bodyOffset: undefined,
      ...(file ? { file } : {}),
    };
  }
  private async indexLegacy(
    context: Context,
    step: Step,
    artifacts: Artifact[],
    artifact: Artifact,
    legacyHashes: string[],
  ): Promise<void> {
    const output = step.output;
    if (output && typeof output === "object" && !Array.isArray(output)) {
      // Only write digests derived from bytes verified against the immutable descriptor.
      const indexer = this.store.scoped({ ...context, userId: RECOVERY_PRINCIPAL, role: "OWNER" });
      await indexer.videoRunStep.updateMany({
        where: { id: step.id, runId: step.runId, updatedAt: step.updatedAt },
        data: {
          output: {
            ...output,
            storageArtifacts: artifacts.map((item) =>
              item === artifact ? { ...item, deliveryChunkHashes: legacyHashes } : item,
            ),
          },
        },
      });
    }
  }
  public async sweep(context: Context): Promise<void> {
    if (this.storage.expiresRunDrafts) return;
    const db = this.store.scoped(context);
    const steps = await db.videoRunStep.findMany({ where: {} });
    for (const step of steps) {
      const artifacts = z.array(ArtifactSchema).safeParse(this.descriptors(step.output));
      if (!artifacts.success) continue;
      const expired = artifacts.data.filter(
        (a) => a.expiresAt && Date.parse(a.expiresAt) <= Date.now(),
      );
      for (const artifact of expired)
        await this.storage.deleteObject({
          workspaceId: context.workspaceId,
          objectKey: artifact.objectKey,
        });
    }
  }
  public async refreshManifests(context: Context, runId: string): Promise<void> {
    await refreshAssemblyManifests(
      this.store,
      this,
      this.storage,
      { ...context, userId: RECOVERY_PRINCIPAL, role: "OWNER" },
      runId,
    );
  }
  public forStep(step: Pick<Step, "key" | "state" | "output"> | null): Artifact[] {
    const artifacts = this.descriptors(step?.output);
    if (
      !step ||
      artifacts.length ||
      step.state !== "SUCCEEDED" ||
      !/^media:keyframe:\d+:v\d+$/.test(step.key)
    )
      return artifacts;
    const saved = z
      .object({ result: z.object({ artifact: ArtifactSchema }) })
      .safeParse(step.output);
    const poster = saved.data?.result.artifact;
    return poster?.kind === "keyframes" && poster.contentType.startsWith("image/") ? [poster] : [];
  }

  public descriptors(output: unknown): Artifact[] {
    const parsed = z
      .object({ storageArtifacts: z.array(ArtifactSchema) })
      .passthrough()
      .safeParse(output);
    return parsed.success ? parsed.data.storageArtifacts : [];
  }
  public views(context: Context, runId: string, stepId: string, value: unknown): unknown[] {
    const artifacts = z.array(ArtifactSchema).safeParse(value);
    if (!artifacts.success) return [];
    return artifacts.data
      .filter((a) => !a.expiresAt || Date.parse(a.expiresAt) > Date.now())
      .map((a) => ({
        kind: a.kind,
        checksumSha256: a.checksumSha256,
        objectKey: a.objectKey,
        contentType: a.contentType,
        byteSize: a.byteSize,
        expiresAt: a.expiresAt,
        url: this.sign(context, runId, stepId, a),
      }));
  }
  private mac(value: string): string {
    return createHmac("sha256", this.signingKey).update(value).digest("hex");
  }
}
