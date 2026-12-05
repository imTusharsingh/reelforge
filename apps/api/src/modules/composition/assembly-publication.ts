import { createHash } from "node:crypto";
import { AssemblyManifestSchema, type ChannelBrief, type MediaReceipt } from "@reelforge/contracts";
import { settleAssemblyRender } from "../../render-task/run-render-claim.js";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import { hasOpenRenderStage, isRenderStage } from "../runs/run-render-stage.js";
import type { Artifact, Context, Run, Scoped } from "../runs/runs.types.js";
import type { MediaAccess } from "../scene-media/media-access.js";
import type { MediaPlanning } from "../scene-media/media-planning.js";
import { saveAssemblyOutput } from "./assembly-archive.js";
import { assertAssemblyCost, missingShotReceipt, publicationPrices } from "./assembly-receipts.js";
import type { MediaRenderer } from "./media-render.js";
import type { stagedAssembly } from "./staged-assembly.js";

export type AssemblyPublication = {
  access: MediaAccess;
  context: Context;
  run: Run;
  brief: ChannelBrief;
  plan: NonNullable<Awaited<ReturnType<MediaPlanning["saved"]>>>;
  receipts: MediaReceipt[];
  rendered: Awaited<ReturnType<MediaRenderer["render"]>>;
  staged: Awaited<ReturnType<typeof stagedAssembly>> | undefined;
};

export async function publishAssembly(input: AssemblyPublication): Promise<Artifact[] | null> {
  const { access, context, run, rendered, staged } = input;
  const preparedManifest = staged
    ? await assemblyManifestBytes(input, access.runs.store.scoped(context))
    : undefined;
  const outputScope = staged && { runId: run.id, lane: "output" as const };
  const preparedDescriptor = preparedManifest
    ? await access.artifacts.put(
        context,
        "manifest",
        preparedManifest,
        "application/json",
        true,
        outputScope,
      )
    : undefined;
  const artifacts = await Promise.all([
    access.artifacts.put(context, "final", rendered.video, "video/mp4", !!staged, outputScope),
    access.artifacts.putCover(context, rendered.cover, !!staged, staged ? run.id : undefined),
    access.artifacts.put(
      context,
      "captions",
      Buffer.from(JSON.stringify(rendered.words)),
      "application/json",
    ),
  ]);

  if (staged)
    return settleAssemblyRender(access.runs.store, context, staged.scope, async (db, current) => {
      await staged.assertInputs(db);
      return archiveAssembly(input, artifacts, db, current, {
        bytes: preparedManifest!,
        descriptor: preparedDescriptor!,
      });
    });
  const result = await access.runs.store.mutate(
    context,
    run.id,
    "assembly_created",
    async (db, current) => {
      const value = await archiveAssembly(input, artifacts, db, current);
      return { value, payload: value ? {} : { replay: true } };
    },
  );
  return result.value;
}

async function archiveAssembly(
  input: AssemblyPublication,
  artifacts: Artifact[],
  db: Scoped,
  current: Run,
  prepared?: { bytes: Buffer; descriptor: Artifact },
): Promise<Artifact[] | null> {
  const { access, context, run, receipts } = input;
  if (isRenderStage(run.state) && !(await hasOpenRenderStage(db, current, run.state)))
    throw new AssemblyInterrupted(null);
  if (await db.videoRunStep.findFirst({ where: { runId: run.id, key: "local:assembly" } }))
    return null;
  const manifest = await assemblyManifestBytes(input, db);
  if (prepared && !prepared.bytes.equals(manifest)) throw new AssemblyInterrupted(0);
  const descriptor =
    prepared?.descriptor ??
    (await access.artifacts.put(context, "manifest", manifest, "application/json"));
  const storageArtifacts = [...artifacts, descriptor];
  const selectedShots = receipts
    .filter((receipt) => receipt.key.startsWith("shot-"))
    .map(({ key, checksumSha256, providerJobId }) => ({
      key,
      checksumSha256,
      providerJobId: providerJobId ?? null,
    }));
  await saveAssemblyOutput(db, run, current.revision, storageArtifacts, selectedShots);
  return storageArtifacts;
}

async function assemblyManifestBytes(
  { context, run, brief, plan, receipts, rendered }: AssemblyPublication,
  db: Scoped,
): Promise<Buffer> {
  const prices = await publicationPrices(db, run.id, receipts);
  if (!prices) throw missingShotReceipt();
  const budget = await db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } });
  assertAssemblyCost(budget.spentMinor);
  const manifest = AssemblyManifestSchema.parse({
    schemaVersion: "1.0",
    workspaceId: context.workspaceId,
    runId: run.id,
    briefId: brief.id,
    briefVersion: brief.version,
    durationSeconds: rendered.duration,
    width: 1080,
    height: 1920,
    fps: 24,
    videoCodec: "h264",
    narrationLanguage: brief.languages.narration,
    receipts: prices,
    words: rendered.words,
    promptVersions: plan.manifest.prompts,
    totalCostMinor: budget.spentMinor,
    videoChecksumSha256: createHash("sha256").update(rendered.video).digest("hex"),
  });
  return Buffer.from(JSON.stringify(manifest));
}
