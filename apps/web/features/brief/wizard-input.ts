import { OnboardingInputSchema } from "../../../../packages/contracts/src/channel-brief";

export const channelNameLimit = 200;
export const WizardInputSchema = OnboardingInputSchema.extend({
  channelName: OnboardingInputSchema.shape.niche,
});
export type WizardInput = ReturnType<typeof WizardInputSchema.parse>;

export function parseWizardDraft(input: unknown): WizardInput | undefined {
  const current = WizardInputSchema.safeParse(input);
  if (current.success) return current.data;
  // Old drafts and checkpoints used the topic as the name. Preserve that choice on restore.
  const legacy = OnboardingInputSchema.safeParse(input);
  return legacy.success ? { ...legacy.data, channelName: legacy.data.niche } : undefined;
}
