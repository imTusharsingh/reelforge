import { z } from "zod";

export const words = (value: string): number => value.trim().split(/\s+/u).filter(Boolean).length;
function boundedWords(max: number): z.ZodString {
  return z
    .string()
    .trim()
    .min(1)
    .refine((value) => words(value) <= max, `Maximum ${max} words`);
}
export const HookSchema = boundedWords(20);
export const CtaSchema = boundedWords(15);
export const NARRATION_WORDS_PER_SECOND = 3.5;

export function narrationWordLimit(targetDurationSeconds: number, pace = 1): number {
  return Math.ceil(targetDurationSeconds * pace * NARRATION_WORDS_PER_SECOND);
}

/** Conservative speech budget: 210 words/minute. Scene body avoids duplicate aggregate text. */
export function scriptWordBudget(input: {
  hook: string;
  cta: string;
  dialogue: string;
  narration?: string | undefined;
  metadata: { targetDurationSeconds: number };
  narratorPace?: number;
  scenes: readonly { dialogue: string; narration?: string | undefined }[];
}): boolean {
  const sceneBody = input.scenes
    .map((scene) => `${scene.dialogue} ${scene.narration ?? ""}`)
    .join(" ")
    .trim();
  const body = sceneBody || `${input.dialogue} ${input.narration ?? ""}`;
  return (
    words(`${input.hook} ${body} ${input.cta}`) <=
    narrationWordLimit(input.metadata.targetDurationSeconds, input.narratorPace)
  );
}
