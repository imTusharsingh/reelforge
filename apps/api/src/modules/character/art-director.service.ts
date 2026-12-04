import { validatePlanningShots } from "../script/planning-validation.js";
import { PlanningCharacterService } from "./planning-character.service.js";
import { screenPlanningContent, validatePlanningAccess } from "../script/planning-guardrails.js";
import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  ArtPlanSchema,
  type ArtPlan,
  PlanningRequestSchema,
  type PlanningRequest,
  type ShotSpec,
  type ReferenceAsset,
  type PlanningPromptReceipt,
} from "@reelforge/contracts";
import {
  PLANNING_TEXT,
  PLANNING_IMAGES,
  REFERENCE_LIBRARY,
  type TextPort,
  type ImageGenPort,
  type ReferenceLibrary,
} from "../reference-library/planning.ports.js";
import { PlanningPromptService } from "../config/planning-prompt.service.js";
import { planningModels } from "../config/planning-prompts.js";
import { PlanningReferenceAssetsService } from "../asset/planning-reference-assets.service.js";
import type { WorkspaceContext } from "../identity/identity.types.js";
import {
  selectReferences,
  referencePins,
  planningReferencePins,
} from "../reference-library/reference-selection.js";

type ReferenceKind = "CHARACTER" | "STYLE";
type DraftReference = { kind: ReferenceKind; prompt: string; idempotencyKey: string };
export type ArtBudgetPhase =
  | { phase: "before-art"; needsStyle: boolean }
  | { phase: "before-references"; idempotencyKeys: readonly string[] };
export type ArtBudgetCheck = (phase: ArtBudgetPhase) => Promise<void>;
type Design = { plan: ArtPlan; prompt: PlanningPromptReceipt; references: ReferenceAsset[] };

function referenceDrafts(channelId: string, plan: ArtPlan): DraftReference[] {
  const specs = [
    ...Object.entries(plan.character ?? {}).map(([view, description]) => ({
      kind: "CHARACTER" as const,
      prompt: `${view}: ${description}`,
    })),
    { kind: "STYLE" as const, prompt: plan.styleFrame },
  ];
  return specs.map((spec, ordinal) => ({
    ...spec,
    idempotencyKey: `${channelId}:${spec.kind}:${ordinal}`,
  }));
}

export interface ArtDirector {
  design(
    context: WorkspaceContext,
    request: PlanningRequest,
    shots: readonly ShotSpec[],
    checkBudget?: ArtBudgetCheck,
  ): Promise<{
    references: ReferenceAsset[];
    shots: ShotSpec[];
    voiceId: string;
    prompt: PlanningPromptReceipt;
  }>;
}
@Injectable()
export class ArtDirectorService implements ArtDirector {
  public constructor(
    @Inject(PLANNING_TEXT) private readonly text: TextPort,
    @Inject(PLANNING_IMAGES) private readonly images: ImageGenPort,
    @Inject(REFERENCE_LIBRARY) private readonly library: ReferenceLibrary,
    private readonly prompts: PlanningPromptService,
    private readonly assets: PlanningReferenceAssetsService,
    private readonly characters: PlanningCharacterService,
  ) {}
  public async design(
    context: WorkspaceContext,
    value: PlanningRequest,
    valueShots: readonly ShotSpec[],
    checkBudget?: ArtBudgetCheck,
  ): Promise<{
    references: ReferenceAsset[];
    shots: ShotSpec[];
    voiceId: string;
    prompt: PlanningPromptReceipt;
  }> {
    const request = PlanningRequestSchema.parse(value);
    const shots = validatePlanningShots(valueShots, request);
    validatePlanningAccess(context, request);
    if (
      shots.some((shot) => shot.workspaceId !== context.workspaceId || shot.runId !== request.runId)
    )
      throw new Error("Foreign shot");
    const voice = request.brief.narratorVoice;
    if (!voice) throw new Error("Channel narrator voice required");
    const design = await this.designWithReferences(context, request, shots, checkBudget);
    const { plan } = design;
    const references = selectReferences(design.references);
    return {
      references,
      voiceId: voice.voiceId,
      prompt: design.prompt,
      shots: shots.map((shot, ordinal) => ({
        ...shot,
        keyframePrompt: plan.keyframePrompts[ordinal]!,
        motionPrompt: `${shot.motionPrompt}. Single continuous shot. No dialogue or on-screen speech; all speech is TTS.`,
        references: referencePins(references),
      })),
    };
  }
  private async textPlan(
    context: WorkspaceContext,
    request: PlanningRequest,
    shots: readonly ShotSpec[],
  ): Promise<Omit<Design, "references">> {
    const prompt = await this.prompts.capture(context, request.brief.channelId, "art-director");
    let usedPrompt = prompt.receipt;
    const validate = (value: unknown): ArtPlan => {
      const plan = ArtPlanSchema.parse(value);
      if (plan.keyframePrompts.length !== shots.length)
        throw new Error("One keyframe prompt per shot required");
      screenPlanningContent(request, JSON.stringify(plan));
      return plan;
    };
    const plan = validate(
      await this.text.generate({
        workspaceId: context.workspaceId,
        runId: request.runId,
        idempotencyKey: `${request.runId}:art-director`,
        modelId: planningModels.text,
        schema: ArtPlanSchema,
        validateOutput: validate,
        promptVersion: prompt.receipt,
        onPromptUsed: (receipt) => {
          usedPrompt = receipt;
        },
        prompt: `${prompt.prompt}\n${JSON.stringify({ request, shots })}`,
      }),
    );
    return { plan, prompt: usedPrompt };
  }
  private async designWithReferences(
    context: WorkspaceContext,
    request: PlanningRequest,
    shots: readonly ShotSpec[],
    checkBudget?: ArtBudgetCheck,
  ): Promise<Design> {
    const channelId = request.brief.channelId;
    const defaults = await this.library.defaults(context, channelId);
    const pins = planningReferencePins(defaults, request.brief);
    if (pins.length) {
      await checkBudget?.({ phase: "before-art", needsStyle: false });
      const design = await this.textPlan(context, request, shots);
      return { ...design, references: await this.library.resolve(context, pins) };
    }

    return this.library.withInitializationLock(context, channelId, async (assertLocked) => {
      await assertLocked();
      const observed = await this.library.defaults(context, channelId);
      const currentPins = planningReferencePins(observed, request.brief);
      await checkBudget?.({ phase: "before-art", needsStyle: !currentPins.length });
      const design = await this.textPlan(context, request, shots);
      if (currentPins.length)
        return { ...design, references: await this.library.resolve(context, currentPins) };

      const drafts = referenceDrafts(channelId, design.plan);
      await assertLocked();
      await checkBudget?.({
        phase: "before-references",
        idempotencyKeys: drafts.map(({ idempotencyKey }) => idempotencyKey),
      });
      const references = await this.generateReferences(context, request, drafts, assertLocked);
      await assertLocked();
      const initialized = await this.library.initializeDefaults(
        context,
        {
          id: randomUUID(),
          schemaVersion: "1.0",
          workspaceId: context.workspaceId,
          channelId,
          character: referencePins(references.filter((ref) => ref.kind === "CHARACTER")),
          style: referencePins(references.filter((ref) => ref.kind === "STYLE")),
          scenery: [],
          prop: [],
        },
        observed,
      );
      if (initialized) return { ...design, references };

      const latest = await this.library.defaults(context, channelId);
      const latestPins = planningReferencePins(latest, request.brief);
      if (!latestPins.length)
        throw new Error("Channel reference defaults changed during initialization");
      return { ...design, references: await this.library.resolve(context, latestPins) };
    });
  }
  private async generateReferences(
    context: WorkspaceContext,
    request: PlanningRequest,
    drafts: readonly DraftReference[],
    assertLocked: () => Promise<void>,
  ): Promise<ReferenceAsset[]> {
    const references: ReferenceAsset[] = [];
    for (const draft of drafts) {
      await assertLocked();
      references.push(await this.generate(context, request, draft, references, assertLocked));
    }
    const characterRefs = references.filter((ref) => ref.kind === "CHARACTER");
    if (characterRefs.length) {
      const characterVersionId = await this.characters.publish(
        context,
        characterRefs,
        request.brief.narratorVoice!.voiceId,
        request.brief.styleBible.visualStyle,
      );
      for (const reference of characterRefs) reference.characterVersionId = characterVersionId;
    }
    for (const reference of references) await this.library.save(context, reference);
    return references;
  }
  private async generate(
    context: WorkspaceContext,
    request: PlanningRequest,
    { kind, prompt, idempotencyKey }: DraftReference,
    references: ReferenceAsset[],
    assertLocked: () => Promise<void>,
  ): Promise<ReferenceAsset> {
    screenPlanningContent(request, prompt);
    const image = await this.images.generate({
      workspaceId: context.workspaceId,
      runId: request.runId,
      idempotencyKey,
      modelId: planningModels.image,
      prompt,
      references,
      assertLocked,
    });
    const asset = await this.assets.store(context, image);
    const reference: ReferenceAsset = {
      id: randomUUID(),
      referenceId: randomUUID(),
      schemaVersion: "1.0",
      workspaceId: context.workspaceId,
      version: 1,
      kind,
      source: "SYSTEM",
      name: kind,
      assetId: asset.assetId,
      assetVersion: asset.version,
      characterVersionId: null,
      checksumSha256: asset.checksumSha256,
      rights: {
        license: "SYSTEM_GENERATED",
        rightsHolder: context.workspaceId,
        attestedAt: new Date().toISOString(),
      },
      metadata: {
        voiceId: request.brief.narratorVoice!.voiceId,
        styleNotes: request.brief.styleBible.visualStyle,
      },
      createdAt: new Date().toISOString(),
    };
    return reference;
  }
}
