import { EarlyNarration } from "./early-narration.js";
import { fixtureWordAligner } from "./media-recovery.fixture.js";
import type { ReferenceResolver, VideoRoutingState } from "@reelforge/ai-providers";
import { CriticEvidence } from "../quality/critic-evidence.js";
import { CriticPipeline } from "../quality/critic.pipeline.js";
import { CriticStep } from "../quality/critic.step.js";
import { MediaProbe } from "../quality/media-probe.js";
import { RunCritic } from "../quality/run-critic.js";
import { randomUUID } from "node:crypto";
import { ModuleRef } from "@nestjs/core";
import type { PlanningPromptReceipt } from "@reelforge/contracts";
import type { runsFixture, Tenant } from "../runs/runs.fixture.js";
import { RunGeneration } from "../orchestration/video-run.generation.js";
import { RunPlanning } from "../orchestration/video-run.planning.js";
import { RunOutputs } from "../orchestration/video-run.outputs.js";
import { RunsService } from "../runs/runs.service.js";
import { RunsBoundary } from "../runs/runs.boundary.js";
import { RunsArtifacts } from "../runs/runs.artifacts.js";
import { RunPaidCalls } from "../usage-budget/run-paid.js";
import { UsageBudgetService } from "../usage-budget/usage-budget.service.js";
import { ProvidersRuntime } from "../openai/providers.runtime.js";
import { ReferenceLibraryService } from "../reference-library/reference-library.service.js";
import { PlanningPromptService } from "../config/planning-prompt.service.js";
import { PlanningReferenceAssetsService } from "../asset/planning-reference-assets.service.js";
import { PlanningCharacterService } from "../character/planning-character.service.js";
import { AssetService } from "../asset/asset.service.js";
import { MediaAccess } from "../scene-media/media-access.js";
import { MediaAccounts } from "../scene-media/media-accounts.js";
import { MediaJobs } from "../scene-media/media-jobs.js";
import { MediaPorts } from "../scene-media/media-ports.js";
import { MediaFrames } from "../scene-media/media-frames.js";
import { MediaPlanning } from "../scene-media/media-planning.js";
import { MediaBindings } from "../scene-media/media-pipeline.module.js";
import { MediaAssembly } from "./media-assembly.js";
import { MediaRenderer } from "./media-render.js";
import { SpawnProcessRunner } from "./composition.engine.js";
import { fixturePaidText } from "./media-bindings.fixture.js";
import { pipelineProviders } from "./media-fixture.fixture.js";

import { WakeQueue } from "../runs/wake/wake-queue.js";

export async function mediaPipeline(
  fixture: ReturnType<typeof runsFixture>,
  hardCapMinor: number,
  shotCount = 6,
  primaryOutage = false,
  wakeQueue = false,
): Promise<{
  t: Tenant;
  native: Awaited<ReturnType<typeof pipelineProviders>>;
  paid: RunPaidCalls;
  renderer: MediaRenderer;
  assembly: MediaAssembly;
}> {
  const t = await fixture.tenant(
    "L2",
    30,
    {
      providerId: "gemini",
      voiceId: "fixture-voice",
      language: "English",
      pace: 1,
    },
    false,
  );
  if (wakeQueue) {
    t.store.useWakeOutbox = true;
    t.runs.queue = new WakeQueue(t.db);
  }
  const brief = {
    ...t.brief,
    id: randomUUID(),
    version: 2,
    budgetPolicy: { ...t.brief.budgetPolicy, targetMinor: 320, hardCapMinor },
  };
  await t.db.channelBrief.create({
    data: {
      id: brief.id,
      workspaceId: brief.workspaceId,
      channelId: brief.channelId,
      version: brief.version,
      document: brief,
    },
  });
  t.brief = brief;
  t.run = await t.runs.create(t.context, brief.id, randomUUID());
  const native = fixturePaidText(await pipelineProviders(t, shotCount));
  const paid = new RunPaidCalls(new UsageBudgetService(t.db, () => new Date()), t.store);
  const mapping = new Map<unknown, unknown>([
    [RunsService, t.runs],
    [RunPaidCalls, paid],
    [RunsArtifacts, t.artifacts],
    [RunsBoundary, new RunsBoundary({ check: async (): Promise<typeof t.stop> => t.stop }, t.runs)],
    [RunGeneration, t.generation],
    [RunPlanning, t.planning],
    [RunOutputs, t.outputs],
    [AssetService, new AssetService(t.db, t.storage)],
    [ReferenceLibraryService, new ReferenceLibraryService(t.db)],
    [PlanningReferenceAssetsService, new PlanningReferenceAssetsService(t.db, t.storage)],
    [PlanningCharacterService, new PlanningCharacterService(t.db)],
    [
      PlanningPromptService,
      {
        capture: async (
          _context: unknown,
          _channel: unknown,
          role: PlanningPromptReceipt["role"],
        ): Promise<{ prompt: string; receipt: PlanningPromptReceipt }> => ({
          prompt: `fixture ${role}`,
          receipt: {
            role,
            version: 2,
            templateVersionId: randomUUID(),
            promptSnapshotId: randomUUID(),
            configSnapshotId: randomUUID(),
            fingerprintSha256: "a".repeat(64),
          },
        }),
        format: async (): Promise<{ key: string }> => ({ key: "explainer" }),
      },
    ],
  ]);
  const access = new MediaAccess({
    get: (token: unknown): unknown => mapping.get(token),
  } as unknown as ModuleRef);
  const accounts = new MediaAccounts(access),
    jobs = new MediaJobs(access, accounts, t.storage);
  const state: VideoRoutingState = new Map();
  if (primaryOutage)
    state.set("gemini", { failures: 3, openUntil: Date.now() + 60000, accepted: 0, calls: 3 });
  const ports = new MediaPorts(
    access,
    {
      ports: async (_context: unknown, refs: ReferenceResolver) => ({
        ...native,
        ...native.video(refs),
        assertKey: (): void => {},
      }),
      videoState: () => state,
      videoOutcome: () => async (): Promise<void> => {},
    } as unknown as ProvidersRuntime,
    jobs,
  );
  const frames = new MediaFrames(access, jobs, ports, new SpawnProcessRunner()),
    planning = new MediaPlanning(access, accounts, jobs, ports);
  const renderer = new MediaRenderer(t.storage, new SpawnProcessRunner(), fixtureWordAligner);
  const assembly = new MediaAssembly(access, jobs, ports, planning, renderer, t.storage);
  const timing = new EarlyNarration(access, jobs, ports, planning, renderer);
  const binding = new MediaBindings(
    access,
    accounts,
    frames,
    ports,
    jobs,
    planning,
    assembly,
    timing,
  );
  binding.onModuleInit();
  const evidence = new CriticEvidence(
    assembly,
    jobs,
    planning,
    new MediaProbe(new SpawnProcessRunner()),
  );
  new CriticStep(
    access.modules,
    () => new RunCritic(access, accounts, ports, evidence, new CriticPipeline()),
  ).onModuleInit();
  return { t, native, paid, renderer, assembly };
}
