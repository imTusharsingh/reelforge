import { hasAdmittedFargateRender } from "../../render-task/run-render-claim.js";
import { runProviderModels } from "../openai/run-provider-models.js";
import { assemblyOutput } from "./assembly-archive.js";
import {
  assertSavedCaptionFit,
  rejectInvalidSavedCaptionPlan,
} from "../usage-budget/run-caption-admission.js";
import { AUDIO_KEYS, acceptedAudio, failedAudio } from "../runs/run-audio.js";
import {
  artifactTooLarge,
  assertCurrentAssemblyCost,
  assemblyReceipts,
  selectedShotReceipts,
} from "./assembly-receipts.js";
import { z } from "zod";
import { Inject, Injectable, Optional, PayloadTooLargeException } from "@nestjs/common";
import { maxDeliveryBytes } from "../asset/content-delivery.js";
import { isRenderStage, terminalRenderFailure } from "../runs/run-render-stage.js";
import { ShotSpecSchema, planningTranscript, type ChannelBrief } from "@reelforge/contracts";
import { type Context, type Run, type Step, type Artifact } from "../runs/runs.types.js";
import { MediaAccess } from "../scene-media/media-access.js";
import { MediaJobs, type AudioDrainPurpose } from "../scene-media/media-jobs.js";
import { MediaPorts } from "../scene-media/media-ports.js";
import { MediaPlanning } from "../scene-media/media-planning.js";
import { narrationCut, narrationDeliveryDuration } from "./fitted-narration.js";
import { submitNarration } from "./narration-job.js";
import { audioCosts } from "../scene-media/media-prices.js";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import { LocalAssemblyFailure, localRenderFailure } from "./local-assembly-failure.js";
import { MediaRenderer } from "./media-render.js";
import { STORAGE_PORT, type StoragePort } from "../asset/storage/storage.port.js";
import { publishAssembly, type AssemblyPublication } from "./assembly-publication.js";
import { stagedAssembly } from "./staged-assembly.js";
const audioRecoveryDuration = z.number().positive().max(120);
const admittedMusicInput = z.object({ spec: z.object({ durationSeconds: audioRecoveryDuration }) });
const pinnedDuration = z.object({
  brief: z.object({ targetDurationSeconds: audioRecoveryDuration }),
});

type AudioTrack = NonNullable<Awaited<ReturnType<MediaJobs["tick"]>>>;
type AssemblyAudio = { narration: AudioTrack; music: AudioTrack };

@Injectable()
export class MediaAssembly {
  public constructor(
    private readonly access: MediaAccess,
    private readonly jobs: MediaJobs,
    private readonly ports: MediaPorts,
    private readonly planning: MediaPlanning,
    private readonly renderer: MediaRenderer,
    @Optional() @Inject(STORAGE_PORT) private readonly storage?: StoragePort,
  ) {}
  public async execute(context: Context, run: Run, brief: ChannelBrief): Promise<Artifact[]> {
    const existing = await this.cachedForExecution(context, run);
    if (existing.length) return existing;
    const plan = await this.planning
      .saved(context, run, brief)
      .catch(rejectInvalidSavedCaptionPlan);
    if (!plan || !brief.narratorVoice)
      throw new LocalAssemblyFailure(
        "ASSEMBLY_INPUTS_MISSING",
        "Pinned plan and channel voice required",
      );
    const transcript = planningTranscript(plan.script);
    const seconds = plan.manifest.shots.reduce((sum, shot) => sum + shot.durationSeconds, 0);
    assertSavedCaptionFit(transcript, brief.targetDurationSeconds, seconds);
    const db = this.access.runs.store.scoped(context);
    const selected = await selectedShotReceipts(
      db,
      run.id,
      plan.manifest.shots.map((shot) => shot.ordinal),
    );
    const delivery = await narrationDeliveryDuration(db, run, plan.manifest.shots);
    const { narration, music } = await this.audio(context, run, brief, transcript, delivery);
    const fit = await narrationCut(db, run, plan.manifest.shots, narration.receipt);
    const clips = plan.manifest.shots.map((shot, i) => ({
      receipt: selected[i]!,
      seconds: fit?.lengths?.[i] ?? shot.durationSeconds,
      transition: shot.transition,
    }));
    await assertCurrentAssemblyCost(db, run.id);
    const receipts = [...(await assemblyReceipts(db, run.id)), ...selected];
    const inputs = {
      workspaceId: context.workspaceId,
      clips,
      narration: narration.receipt,
      music: music.receipt,
      transcript,
      language: brief.languages.narration,
      pace: fit?.pace ?? brief.narratorVoice.pace,
    };
    return this.renderAndPublish({ context, run, brief, plan, receipts }, inputs);
  }

  private async renderAndPublish(
    publication: Omit<AssemblyPublication, "access" | "rendered" | "staged">,
    inputs: Parameters<MediaRenderer["render"]>[0],
  ): Promise<Artifact[]> {
    const { run, context, plan } = publication;
    const staged =
      run.state === "ASSEMBLING" &&
      (process.env.LOCAL_STAGED_RENDER === "1" ||
        process.env.RENDER_EXECUTOR === "fargate" ||
        (await hasAdmittedFargateRender(this.access.runs.store.scoped(context), run.id)))
        ? await stagedAssembly({
            store: this.access.runs.store,
            context,
            run,
            renderer: this.renderer,
            storage: this.storage,
            checkRenderStop: () => this.access.boundary.check(context, run),
            inputs,
            ordinals: plan.manifest.shots.map((shot) => shot.ordinal),
          })
        : undefined;
    const rendered =
      staged?.rendered ??
      (await this.renderer.render(inputs).catch((error: unknown) => {
        throw localRenderFailure(error);
      }));
    if (rendered.video.byteLength > maxDeliveryBytes) throw artifactTooLarge();
    return publishAssembly({
      access: this.access,
      ...publication,
      rendered,
      staged,
    })
      .then((saved) => saved ?? this.artifacts(context, run))
      .catch((error: unknown) => {
        if (error instanceof PayloadTooLargeException) throw artifactTooLarge();
        throw error;
      });
  }
  private async audio(
    context: Context,
    run: Run,
    brief: ChannelBrief,
    transcript: string,
    seconds: number,
  ): Promise<AssemblyAudio> {
    if (!brief.narratorVoice) throw new Error("Narrator required");
    const ports = await this.ports.forRun(context, run);
    const costs = audioCosts(seconds);
    await this.drainFailedAudio(context, run, ports, seconds);
    const [narration, music] = await Promise.allSettled([
      submitNarration(
        this.jobs,
        context,
        run,
        ports.tts,
        brief.narratorVoice.voiceId,
        transcript,
        seconds,
      ),
      this.jobs.tick(
        context,
        run,
        "music",
        ports.music,
        {
          prompt:
            "Original unobtrusive background bed. Instrumental only; no lyrics, real people, brands or artist imitation.",
          instrumentalOnly: true,
          durationSeconds: seconds,
        },
        costs.music,
        runProviderModels(run.inputSnapshot).music,
        "instrumental-bed:v1",
        seconds,
      ),
    ]);
    if (narration.status === "rejected" || music.status === "rejected") {
      const failure = await failedAudio(this.access.runs.store.scoped(context), run.id);
      if (failure) return this.failAssembly(context, run, failure);
    }
    if (narration.status === "rejected") throw narration.reason;
    if (music.status === "rejected") throw music.reason;
    if (!narration.value || !music.value) throw new AssemblyInterrupted(12000);
    return { narration: narration.value, music: music.value };
  }
  private async drainFailedAudio(
    context: Context,
    run: Run,
    ports: Awaited<ReturnType<MediaPorts["get"]>>,
    seconds: number,
  ): Promise<void> {
    const failed = await failedAudio(this.access.runs.store.scoped(context), run.id);
    if (failed) {
      await this.drainAudio(context, run, ports, seconds, "settlement-only");
      const db = this.access.runs.store.scoped(context);
      if (
        (await db.videoRunStep.findFirst({
          where: { runId: run.id, key: run.state, state: "FAILED" },
        })) &&
        (await acceptedAudio(db, this.access.runs.store.db, run)).length
      )
        throw new AssemblyInterrupted(12000);
      return this.failAssembly(context, run, failed);
    }
  }
  public async collectAdmittedAudio(context: Context, run: Run): Promise<number | null> {
    const db = this.access.runs.store.scoped(context);
    const accepted = await acceptedAudio(db, this.access.runs.store.db, run);
    if (!accepted.length) return null;
    const shots = await db.shotSpec.findMany({ where: { runId: run.id } });
    const parsed = z
      .array(ShotSpecSchema)
      .min(1)
      .safeParse(shots.map((row) => row.document));
    // A malformed storyboard must not strand an already submitted audio job.
    let invalidFit = false;
    const seconds = parsed.success
      ? await narrationDeliveryDuration(db, run, parsed.data).catch((error: unknown) => {
          if (!(error instanceof LocalAssemblyFailure) || error.code !== "NARRATION_INPUT_CHANGED")
            throw error;
          invalidFit = true;
          return this.savedAudioDuration(context, run, accepted);
        })
      : await this.savedAudioDuration(context, run, accepted);
    const closed =
      invalidFit || run.state === "CANCELED" || !!(await terminalRenderFailure(db, run));
    await this.drainAudio(
      context,
      run,
      await this.ports.forRun(context, run),
      seconds,
      closed ? "settlement-only" : "may-render",
      accepted,
    );
    return (await acceptedAudio(db, this.access.runs.store.db, run)).length ? 12000 : null;
  }

  private async savedAudioDuration(context: Context, run: Run, accepted: Step[]): Promise<number> {
    const db = this.access.runs.store.scoped(context);
    const music =
      accepted.find((step) => step.key === "media:music") ??
      (await db.videoRunStep.findFirst({
        where: {
          runId: run.id,
          key: "media:music",
          providerJobId: { not: null },
          state: { in: ["SUCCEEDED", "FAILED"] },
        },
        orderBy: { attempt: "desc" },
        select: { input: true },
      }));
    return (
      admittedMusicInput.safeParse(music?.input).data?.spec.durationSeconds ??
      pinnedDuration.safeParse(run.inputSnapshot).data?.brief.targetDurationSeconds ??
      45
    );
  }

  private async drainAudio(
    context: Context,
    run: Run,
    ports: Awaited<ReturnType<MediaPorts["get"]>>,
    seconds: number,
    purpose: AudioDrainPurpose,
    accepted?: Step[],
  ): Promise<void> {
    const active =
      accepted ??
      (await this.access.runs.store.scoped(context).videoRunStep.findMany({
        where: {
          runId: run.id,
          key: { in: AUDIO_KEYS },
          state: { in: ["RUNNING", "WAITING_EXTERNAL"] },
        },
      }));
    for (const step of active) {
      if (step.key === "media:narration")
        await this.jobs.drainAudio(context, step, ports.tts, seconds, purpose);
      else await this.jobs.drainAudio(context, step, ports.music, seconds, purpose);
    }
  }
  private async failAssembly(context: Context, run: Run, failure: Step): Promise<never> {
    const result = await this.access.runs.store.mutate(
      context,
      run.id,
      "assembly_input_failed",
      async (db, locked) => {
        if (!isRenderStage(run.state) || locked.state !== run.state || locked.pauseReason)
          throw new AssemblyInterrupted(null);
        const code =
          failure.error &&
          typeof failure.error === "object" &&
          "code" in failure.error &&
          typeof failure.error.code === "string"
            ? failure.error.code
            : "PROVIDER_FAILED";
        const changed = await db.videoRunStep.updateMany({
          where: { runId: run.id, key: run.state, state: "RUNNING" },
          data: {
            state: "FAILED",
            finishedAt: new Date(),
            error: { code, inputStepId: failure.id },
          },
        });
        const active = await db.videoRunStep.findFirst({
          where: {
            runId: run.id,
            key: { in: AUDIO_KEYS },
            state: { in: ["RUNNING", "WAITING_EXTERNAL"] },
          },
        });
        if (!changed.count && active) throw new AssemblyInterrupted(12000);
        if (!active)
          await db.videoRun.updateMany({
            where: { id: run.id },
            data: {
              state: "FAILED",
              pauseReason: code,
              ...(locked.effectiveAutonomy === "L3" ? { effectiveAutonomy: "L2" } : {}),
            },
          });
        return {
          value: !!active,
          eventType: changed.count ? "assembly_input_failed" : "assembly_failed",
          payload: { code, inputStepId: failure.id, draining: !!active },
        };
      },
    );
    await this.access.runs.events?.publish(result.event);
    throw new AssemblyInterrupted(result.value ? 12000 : null);
  }
  private async cachedForExecution(context: Context, run: Run): Promise<Artifact[]> {
    const cached = await this.archivedAssembly(context, run);
    const existing = this.access.artifacts.descriptors(cached);
    await assertCurrentAssemblyCost(this.access.runs.store.scoped(context), run.id);
    if (existing.length) {
      if (!existing.some((a) => a.kind === "manifest")) {
        const archive = assemblyOutput.safeParse(cached).data;
        if (archive?.pendingManifest && !archive.manifestArchiveInvalid)
          throw new LocalAssemblyFailure(
            "ASSEMBLY_MANIFEST_PENDING",
            "The saved render is ready, but its updated manifest has not been stored yet.",
            true,
          );
        throw new LocalAssemblyFailure(
          "ASSEMBLY_ARTIFACT_TOO_LARGE",
          "Assembly manifest exceeds delivery budget",
        );
      }
    }
    return existing;
  }

  public async artifacts(context: Context, run: Run): Promise<Artifact[]> {
    return this.access.artifacts.descriptors(await this.archivedAssembly(context, run));
  }

  private async archivedAssembly(context: Context, run: Run): Promise<Step["output"] | undefined> {
    await this.access.artifacts.refreshManifests(context, run.id);
    const step = await this.access.runs.store.scoped(context).videoRunStep.findFirst({
      where: { runId: run.id, key: "local:assembly", state: "SUCCEEDED" },
    });
    return step?.output;
  }
}
