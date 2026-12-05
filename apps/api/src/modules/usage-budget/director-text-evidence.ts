import { ConflictException } from "@nestjs/common";
import { z } from "zod";
import type { Evidence, TextAttemptState } from "./text-attempt-store.js";

const accepted = z.object({ dispatchKey: z.string().min(1), googleId: z.string().min(1) });
const ended = accepted.extend({
  providerStatus: z.enum(["failed", "cancelled", "refused", "unavailable"]),
  usage: z.record(z.string(), z.json()).optional(),
});

export function applyDirectorObservation(
  state: TextAttemptState,
  event: Evidence,
  merge: (state: TextAttemptState, data: z.infer<typeof ended> | z.infer<typeof accepted>) => void,
): void {
  if (event.kind === "DIRECTOR_ACCEPTED") {
    if (!["ARMED", "SENT", "SUCCEEDED"].includes(state.phase))
      throw new ConflictException("Unexpected director acceptance");
    merge(state, accepted.parse(event.data));
    state.directorAccepted = true;
    if (state.phase === "ARMED") state.phase = "SENT";
    return;
  }
  const result = ended.parse(event.data);
  if (!state.directorAccepted || state.googleId !== result.googleId)
    throw new ConflictException("Director response has no matching acceptance");
  if (state.phase === "SUCCEEDED") return;
  if (
    event.kind === "DIRECTOR_UNREADABLE" &&
    (result.providerStatus !== "unavailable" ||
      (state.directorEnded && state.directorEnded !== "unavailable"))
  )
    return;
  // A no-output poll's counts remain in raw evidence, not asserted as completed usage.
  // A late matched result can then supply final counts without replacing billed evidence.
  merge(state, accepted.parse(result));
  state.directorEnded = result.providerStatus;
}
