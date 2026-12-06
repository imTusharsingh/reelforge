import { directorShotSchema, materializeDirectorShots } from "./director-shots.js";
import { validatePlanningShots } from "./planning-validation.js";
import {
  directorExclusionLabels,
  screenPlanningContent as screen,
  validatePlanningAccess,
} from "./planning-guardrails.js";
import { Inject, Injectable } from "@nestjs/common";
import {
  PlanningRequestSchema,
  PlanningScriptSchema,
  narrationWordLimit,
  captionDraftCharacterTarget,
  validatePlanningScript,
  type PlanningRequest,
  type PlanningScript,
  type ShotSpec,
  type PlanningPromptReceipt,
} from "@reelforge/contracts";
import { PLANNING_TEXT, type TextPort } from "../reference-library/planning.ports.js";
import { PlanningPromptService } from "../config/planning-prompt.service.js";
import { planningModels } from "../config/planning-prompts.js";
import type { WorkspaceContext } from "../identity/identity.types.js";

export interface Scriptwriter {
  write(
    context: WorkspaceContext,
    request: PlanningRequest,
  ): Promise<{ script: PlanningScript; prompt: PlanningPromptReceipt }>;
}
export interface Director {
  direct(
    context: WorkspaceContext,
    request: PlanningRequest,
    script: PlanningScript,
    writerVersion?: PlanningPromptReceipt["version"],
  ): Promise<{ shots: ShotSpec[]; prompt: PlanningPromptReceipt }>;
}
@Injectable()
export class ScriptwriterService implements Scriptwriter {
  public constructor(
    @Inject(PLANNING_TEXT) private readonly text: TextPort,
    private readonly prompts: PlanningPromptService,
  ) {}
  public async write(
    context: WorkspaceContext,
    value: PlanningRequest,
  ): Promise<{ script: PlanningScript; prompt: PlanningPromptReceipt }> {
    const request = PlanningRequestSchema.parse(value);
    validatePlanningAccess(context, request);

    const prompt = await this.prompts.capture(context, request.brief.channelId, "scriptwriter");
    let usedPrompt = prompt.receipt;
    const formatTemplate = await this.prompts.format(context, request.format);
    const maxWords = narrationWordLimit(
      request.brief.targetDurationSeconds,
      request.brief.narratorVoice?.pace,
    );
    const captionTarget = captionDraftCharacterTarget(request.brief.targetDurationSeconds);
    const captions = `For readable captions, aim for at most ${captionTarget} characters (including spaces) across the hook, beats, payoff and CTA. Use plain, compact wording and complete thoughts; avoid long terms where a short equivalent works and avoid strings of very short sentences. If space runs out, cut detail before cutting the hook or payoff.\n`;
    const timing =
      request.brief.formatKey === "explainer"
        ? `At the configured narration pace, aim for the last spoken word at ${request.brief.targetDurationSeconds - 2} seconds, leaving about 2 seconds of outro. If the read would be short, add a useful explanation or concrete example, not filler or written-out pauses.
`
        : "";
    const validate = (
      value: unknown,
      version?: PlanningPromptReceipt["version"],
    ): PlanningScript => {
      const script = validatePlanningScript(value, request, version);
      screen(request, script);
      return script;
    };
    const output = await this.text.generate({
      workspaceId: context.workspaceId,
      runId: request.runId,
      idempotencyKey: `${request.runId}:scriptwriter`,
      modelId: planningModels.text,
      schema: PlanningScriptSchema,
      validateOutput: validate,
      promptVersion: prompt.receipt,
      onPromptUsed: (receipt) => {
        usedPrompt = receipt;
      },
      prompt: `${prompt.prompt}\nUse at most ${maxWords} words for the entire narration, including the hook and CTA.\n${captions}${timing}${JSON.stringify({ request, formatTemplate })}`,
    });
    return { script: validate(output, usedPrompt.version), prompt: usedPrompt };
  }
}
@Injectable()
export class DirectorService implements Director {
  public constructor(
    @Inject(PLANNING_TEXT) private readonly text: TextPort,
    private readonly prompts: PlanningPromptService,
  ) {}
  public async direct(
    context: WorkspaceContext,
    value: PlanningRequest,
    valueScript: PlanningScript,
    writerVersion?: PlanningPromptReceipt["version"],
  ): Promise<{ shots: ShotSpec[]; prompt: PlanningPromptReceipt }> {
    const request = PlanningRequestSchema.parse(value);
    validatePlanningAccess(context, request);
    const script = validatePlanningScript(valueScript, request, writerVersion);
    screen(request, script);
    const prompt = await this.prompts.capture(context, request.brief.channelId, "director");
    let usedPrompt = prompt.receipt;
    const owner = { runId: request.runId, workspaceId: request.brief.workspaceId };
    const validate = (output: unknown, version = prompt.receipt.version): ShotSpec[] =>
      validatePlanningShots(materializeDirectorShots(output, owner, version), request, script);
    const output = await this.text.generate({
      workspaceId: context.workspaceId,
      runId: request.runId,
      idempotencyKey: `${request.runId}:director`,
      modelId: planningModels.text,
      schema: directorShotSchema(prompt.receipt.version),
      validateOutput: validate,
      promptVersion: prompt.receipt,
      onPromptUsed: (receipt) => {
        usedPrompt = receipt;
      },
      prompt: `${prompt.prompt}\nKeep real-person likenesses and branding out of generated visuals. Copy the supplied narration verbatim into voLine across the shots. In negativePrompt, choose only the applicable comma-separated generic labels from this list.\n${directorExclusionLabels}\nOmit any exclusion label that matches a Brief ban.\n${JSON.stringify({ request, script })}`,
    });
    return { shots: validate(output, usedPrompt.version), prompt: usedPrompt };
  }
}
