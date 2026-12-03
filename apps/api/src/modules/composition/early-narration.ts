import { Injectable } from "@nestjs/common";
import { planningTranscript, type ChannelBrief } from "@reelforge/contracts";
import { z } from "zod";
import { MediaAccess } from "../scene-media/media-access.js";
import { MediaJobs } from "../scene-media/media-jobs.js";
import { MediaPorts } from "../scene-media/media-ports.js";
import { MediaPlanning } from "../scene-media/media-planning.js";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import type { Context, Run } from "../runs/runs.types.js";
import {
  assertSavedCaptionFit,
  rejectInvalidSavedCaptionPlan,
} from "../usage-budget/run-caption-admission.js";
import { savedCaptionRejection } from "../orchestration/saved-caption-recovery.js";
import { failedAudio } from "../runs/run-audio.js";
import { MediaRenderer } from "./media-render.js";
import { LocalAssemblyFailure, localRenderFailure } from "./local-assembly-failure.js";
import { narrationCut, saveNarrationFit } from "./fitted-narration.js";
import { submitNarration } from "./narration-job.js";

const savedVoice = z.object({ spec: z.object({ text: z.string(), voice: z.string() }) });
const failureDetails = z.object({ code: z.string(), message: z.string().optional() });

@Injectable()
export class EarlyNarration {
  public constructor(
    private readonly access: MediaAccess,
    private readonly jobs: MediaJobs,
    private readonly ports: MediaPorts,
    private readonly planning: MediaPlanning,
    private readonly renderer: MediaRenderer,
  ) {}

  public async check(context: Context, run: Run, brief: ChannelBrief): Promise<void> {
    // Other formats may intentionally use longer unvoiced passages.
    if (brief.formatKey !== "explainer") return;
    try {
      await this.measure(context, run, brief);
    } catch (error) {
      if (error instanceof LocalAssemblyFailure) {
        if (error.retryable) throw new AssemblyInterrupted(12000);
        return this.reject(context, run, error.code, error.message);
      }
      const captions = savedCaptionRejection(error);
      if (captions) return this.reject(context, run, captions.code, captions.message);
      const db = this.access.runs.store.scoped(context);
      const failed = await failedAudio(db, run.id);
      if (failed?.key !== "media:narration") throw error;
      const info = failureDetails.safeParse(failed.error).data;
      return this.reject(
        context,
        run,
        info?.code ?? "PROVIDER_FAILED",
        info?.message ?? "Narration could not be generated.",
      );
    }
  }

  private async measure(context: Context, run: Run, brief: ChannelBrief): Promise<void> {
    const plan = await this.planning
      .saved(context, run, brief)
      .catch(rejectInvalidSavedCaptionPlan);
    if (!plan || !brief.narratorVoice)
      throw new LocalAssemblyFailure("ASSEMBLY_INPUTS_MISSING", "Saved plan and narrator required");
    const shots = plan.manifest.shots;
    const seconds = shots.reduce((sum, shot) => sum + shot.durationSeconds, 0);
    const transcript = planningTranscript(plan.script);
    assertSavedCaptionFit(transcript, brief.targetDurationSeconds, seconds);
    const voice = brief.narratorVoice.voiceId;
    const db = this.access.runs.store.scoped(context);
    const existingBudget = await db.budgetEnvelope.findFirst({ where: { runId: run.id } });
    const previous = await db.videoRunStep.findFirst({
      where: { runId: run.id, key: "media:narration" },
      orderBy: { attempt: "desc" },
    });
    if (previous) {
      const saved = savedVoice.safeParse(previous.input).data?.spec;
      if (saved?.text !== transcript || saved.voice !== voice)
        throw new LocalAssemblyFailure(
          "NARRATION_INPUT_CHANGED",
          "Saved narration does not match the pinned Short.",
        );
    }
    const { tts } = await this.ports.forRun(context, run);
    const completed = await submitNarration(
      this.jobs,
      context,
      run,
      tts,
      voice,
      transcript,
      seconds,
      true,
    );
    if (!completed) throw new AssemblyInterrupted(12000);
    if (await narrationCut(db, run.id, shots, completed.receipt)) return;
    const fit = await this.renderer
      .checkNarrationTiming(
        {
          workspaceId: context.workspaceId,
          narration: completed.receipt,
          transcript,
          language: brief.languages.narration,
          pace: brief.narratorVoice.pace,
        },
        brief.formatKey,
        seconds,
        shots,
        !existingBudget,
      )
      .catch((error: unknown) => {
        throw localRenderFailure(error);
      });
    if (fit) {
      assertSavedCaptionFit(transcript, brief.targetDurationSeconds, fit.cutSeconds);
      await saveNarrationFit(this.access.runs.store, context, run, completed.receipt, seconds, fit);
    }
  }

  private async reject(context: Context, run: Run, code: string, message: string): Promise<never> {
    const result = await this.access.runs.store.mutate(
      context,
      run.id,
      "transition",
      async (db, current) => {
        if (current.state !== "SHOT_PLANNING" || current.pauseReason)
          throw new AssemblyInterrupted(null);
        const receipt = await db.videoRunStep.findFirst({
          where: {
            runId: run.id,
            key: "media:narration",
            state: { in: ["RUNNING", "WAITING_EXTERNAL"] },
          },
          select: { id: true },
        });
        // A definitive timing failure follows settlement. Never close an in-flight audio admission.
        if (receipt) throw new AssemblyInterrupted(12000);
        await db.videoRun.updateMany({
          where: { id: run.id },
          data: {
            state: "FAILED",
            pauseReason: code,
            ...(current.effectiveAutonomy === "L3" ? { effectiveAutonomy: "L2" } : {}),
          },
        });
        return {
          value: null,
          payload: { from: current.state, to: "FAILED", reason: code, message },
        };
      },
    );
    await this.access.runs.events?.publish(result.event);
    throw new AssemblyInterrupted(null);
  }
}
