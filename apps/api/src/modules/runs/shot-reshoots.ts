import { z } from "zod";
import type { Scoped, Step } from "./runs.types.js";

export const MAX_SHOT_RESHOOTS = 2;

const request = z.object({ ordinal: z.int().nonnegative(), attempt: z.int().positive() });
const legacyReedit = z.strictObject({});

export function isLegacyEmptyReedit(step: Pick<Step, "key" | "input">): boolean {
  return step.key === "REEDIT" && legacyReedit.safeParse(step.input).success;
}

export async function shotReshoots(
  db: Scoped,
  runId: string,
): Promise<{ key: string; attempt: number }[]> {
  const events = await db.runEvent.findMany({
    where: { runId, type: "reshoot_requested" },
    select: { payload: true },
  });
  return events.map(({ payload }) => {
    const { ordinal, attempt } = request.parse(payload);
    return { key: `shot-${ordinal}`, attempt };
  });
}

/** A refused or abandoned reshoot can produce its usable clip on a later physical attempt. */
export function completedRedos<T extends Pick<Step, "state" | "key" | "attempt" | "input">>(
  steps: T[],
  requests: Awaited<ReturnType<typeof shotReshoots>>,
): T[] {
  const successes = steps
    .filter((step) => step.state === "SUCCEEDED")
    .sort((a, b) => a.attempt - b.attempt);
  return [
    // Legacy empty re-edits still occupy their original critic revision, but do not
    // change its assembly inputs. Renumbering could abandon an already paid attempt.
    ...successes.filter(
      (step) =>
        step.key === "REEDIT" &&
        !z.object({ unchanged: z.literal(true) }).safeParse(step.input).success,
    ),
    ...requests.flatMap(
      (request) =>
        successes.find((step) => step.key === request.key && step.attempt >= request.attempt) ?? [],
    ),
  ];
}
