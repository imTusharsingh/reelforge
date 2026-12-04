import { RunsArtifacts } from "../runs/runs.artifacts.js";
import { assemblyOutput } from "../composition/assembly-archive.js";
import { createHash } from "node:crypto";
import { ConflictException, Inject, Injectable } from "@nestjs/common";
import {
  AssemblyManifestSchema,
  criticGatesPass,
  criticReport,
  humanGatesPass,
  PackagingSchema,
  VideoRunPublishingPackageSchema,
} from "@reelforge/contracts";
import { z } from "zod";
import { EMERGENCY_STOP_PORT, type EmergencyStopPort } from "../admin/emergency-stop.types.js";
import {
  STORAGE_PORT,
  StorageObjectNotFoundError,
  type StoragePort,
} from "../asset/storage/storage.port.js";
import { envelopeRoom } from "../usage-budget/run-envelope.js";
import { ArtifactSchema, type Artifact, type Context, type Run } from "../runs/runs.types.js";
import { RunsStore } from "../runs/runs.store.js";

const packaging = z.object({ result: z.object({ packaging: PackagingSchema }) });
const descriptors = z.object({ storageArtifacts: z.array(ArtifactSchema) });

/** A verified bad package can never pass by retrying the same approved revision. */
export class InvalidNativePublishingPackage extends ConflictException {}

/** Native preview path; it has no remote destination or legacy publication authority. */
@Injectable()
export class VideoRunPublishingSource {
  public constructor(
    private readonly runs: RunsStore,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(EMERGENCY_STOP_PORT) private readonly stop: EmergencyStopPort,
    private readonly artifacts: RunsArtifacts,
  ) {}
  public async package(
    context: Context,
    run: Run,
  ): Promise<z.infer<typeof VideoRunPublishingPackageSchema>> {
    const scope = { workspaceId: context.workspaceId, channelId: run.channelId };
    if ((await this.stop.check(scope)).stopped)
      throw new ConflictException("Publishing is stopped");
    const db = this.runs.scoped(context);
    const where = { runId: run.id };
    const [decision, review, archive, metadata, budget] = await Promise.all([
      db.runEvent.findFirst({
        where: { ...where, type: { in: ["approved", "auto_approved", "human_rejected"] } },
        orderBy: { sequence: "desc" },
      }),
      db.videoRunStep.findFirst({
        where: { ...where, key: "CRITIC" },
        orderBy: { attempt: "desc" },
      }),
      db.videoRunStep.findFirst({
        where: { ...where, key: "local:assembly" },
        orderBy: { attempt: "desc" },
      }),
      db.videoRunStep.findFirst({
        where: { ...where, key: "quality:packaging" },
        orderBy: { attempt: "desc" },
      }),
      db.budgetEnvelope.findFirst({ where }),
    ]);
    const report = criticReport(review?.output);
    const gates =
      decision?.type === "approved"
        ? humanGatesPass(report)
        : decision?.type === "auto_approved" &&
          run.effectiveAutonomy === "L3" &&
          run.approvedShortsAtStart >= 10 &&
          criticGatesPass(report);
    if (!gates || review?.state !== "SUCCEEDED" || !budget || !envelopeRoom(budget, 0))
      throw new ConflictException("The approved Short no longer has passing publishing gates");
    await this.repairPendingManifest(context, run, archive?.output);
    const media = descriptors.safeParse(archive?.output).data?.storageArtifacts ?? [];
    const video = media.find((row) => row.kind === "final" && row.contentType === "video/mp4");
    const manifest = media.find((row) => row.kind === "manifest");
    const data = packaging.safeParse(metadata?.output).data?.result.packaging;
    if (
      metadata?.state !== "SUCCEEDED" ||
      !data ||
      archive?.state !== "SUCCEEDED" ||
      !video ||
      !manifest
    )
      throw new InvalidNativePublishingPackage(
        "The approved Short is missing its saved video package",
      );
    await this.verify(context, run, video, manifest, data.coverFrameTimestampMs);
    return VideoRunPublishingPackageSchema.parse({
      ...data,
      source: "video_run",
      videoChecksumSha256: video.checksumSha256,
    });
  }
  private async repairPendingManifest(context: Context, run: Run, output: unknown): Promise<void> {
    const saved = assemblyOutput.safeParse(output).data;
    if (saved?.pendingManifest && !saved.manifestArchiveInvalid) {
      await this.artifacts.refreshManifests(context, run.id);
      // The scheduler must take a fresh approval and revision snapshot after repair.
      throw new ConflictException(
        "The saved publishing manifest is being reconciled. Retry the dry-run slot.",
      );
    }
  }
  private async verify(
    context: Context,
    run: Run,
    video: Artifact,
    manifest: Artifact,
    coverMs: number,
  ): Promise<void> {
    const [final, receipt] = await Promise.all([
      this.bytes(context, video),
      this.bytes(context, manifest),
    ]);
    const evidence = AssemblyManifestSchema.safeParse(manifestValue(receipt));
    if (
      !evidence.success ||
      evidence.data.workspaceId !== context.workspaceId ||
      evidence.data.runId !== run.id ||
      evidence.data.briefId !== run.channelBriefId ||
      evidence.data.briefVersion !== run.channelBriefVersion ||
      evidence.data.videoChecksumSha256 !== video.checksumSha256 ||
      final.length === 0 ||
      coverMs >= evidence.data.durationSeconds * 1000
    )
      throw new InvalidNativePublishingPackage(
        "The approved video does not match its saved render evidence",
      );
  }
  private async bytes(context: Context, artifact: Artifact): Promise<Buffer> {
    if (artifact.expiresAt != null || artifact.byteSize > 128 * 1024 * 1024)
      throw new InvalidNativePublishingPackage("The approved media is not a retained deliverable");
    const bytes = await this.storage
      .getObject({ workspaceId: context.workspaceId, objectKey: artifact.objectKey })
      .catch((error: unknown) => {
        if (error instanceof StorageObjectNotFoundError)
          throw new InvalidNativePublishingPackage("The approved media file is missing");
        throw error;
      });
    if (
      bytes.length !== artifact.byteSize ||
      createHash("sha256").update(bytes).digest("hex") !== artifact.checksumSha256
    )
      throw new InvalidNativePublishingPackage("The saved media checksum does not match");
    return bytes;
  }
}

function manifestValue(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    throw new InvalidNativePublishingPackage("The saved publishing manifest is not valid JSON");
  }
}
