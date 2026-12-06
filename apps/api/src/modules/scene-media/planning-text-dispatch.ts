import { ProviderFailure } from "@reelforge/ai-providers";
import { z } from "zod";
import { directorShotSchema } from "../script/director-shots.js";
import type { TextPort } from "../reference-library/planning.ports.js";
import { planningPromptReceiptSchema } from "../script/planning.service.js";
import type { Context, Run, Step } from "../runs/runs.types.js";
import { InvalidCompletedScript, validationMessage } from "../script/script-repair.js";
import {
  DirectorSubmitted,
  paidTextEnabled,
  type PaidTextResult,
} from "../usage-budget/text-attempt-runtime.js";
import type { MediaAccounts } from "./media-accounts.js";
import type { MediaPorts } from "./media-ports.js";

const scriptwriterTimeoutMs = 120_000;

const planningSpec = z.object({
  repairOf: z.uuid().optional(),
  prompt: z.string(),
  promptVersion: planningPromptReceiptSchema,
});
export function savedPlanningSpec(step: Step): z.infer<typeof planningSpec> {
  return z.object({ spec: planningSpec }).parse(step.input).spec;
}

export type PlanningTextInput = Parameters<TextPort["generate"]>[0];

export function replayPlanningText(step: Step): PaidTextResult {
  const saved = z
    .object({
      output: z.json(),
      providerJobId: z.string().nullable(),
      dispatchKey: z.string().optional(),
      usage: z.record(z.string(), z.unknown()),
    })
    .safeParse(step.output);
  if (!saved.success || (saved.data.dispatchKey && saved.data.dispatchKey !== step.idempotencyKey))
    throw new Error(`RECONCILE_REQUIRED: text submission outcome unknown (${step.id})`);
  return {
    ...saved.data,
    dispatchKey: step.idempotencyKey,
    providerJobId:
      saved.data.providerJobId === step.idempotencyKey ? null : saved.data.providerJobId,
  };
}

export async function dispatchPlanningText(
  ports: MediaPorts,
  accounts: MediaAccounts,
  context: Context,
  run: Run,
  step: Step,
  input: PlanningTextInput,
): Promise<PaidTextResult> {
  // Resolve local configuration before the final run/stop check at the transport boundary.
  const native = paidTextEnabled()
    ? await ports
        .forRun(context, run)
        .catch((error: unknown) => accounts.refuseTextPreparation(context, step, error))
    : null;
  const transport = native?.text.completePaid?.bind(native.text);
  const writer = input.promptVersion.role === "scriptwriter";
  const schema =
    input.promptVersion.role === "director"
      ? directorShotSchema(input.promptVersion.version)
      : input.schema;
  const spec = {
    prompt: input.prompt,
    jsonSchema: z.toJSONSchema(schema),
    parse: (value: unknown): unknown => (writer ? value : schema.parse(value)),
  };
  return accounts.dispatchTextAttempt(context, step, async (sent) => {
    if (
      input.promptVersion.role === "director" &&
      typeof native?.text.submitPaidBackground === "function" &&
      typeof native.text.readBackground === "function"
    ) {
      const id = await native.text.submitPaidBackground(spec, step.idempotencyKey, sent);
      if (!id || id === step.idempotencyKey) throw new ProviderFailure("INVALID", true);
      throw new DirectorSubmitted(id);
    }
    if (!transport) throw new ProviderFailure("NOT_CONFIGURED", false);
    const result = writer
      ? await transport(spec, step.idempotencyKey, sent, scriptwriterTimeoutMs)
      : await transport(spec, step.idempotencyKey, sent);
    if (writer && result.dispatchKey === step.idempotencyKey) {
      try {
        input.validateOutput?.(input.schema.parse(result.output));
      } catch (error) {
        throw new InvalidCompletedScript(
          result,
          step.idempotencyKey,
          validationMessage(error),
          JSON.stringify(result.output),
        );
      }
    }
    return result;
  });
}
