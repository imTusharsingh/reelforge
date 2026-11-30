import { createHash } from "node:crypto";
import { PlanningShotsSchema, ShotSpecSchema, type ShotSpec } from "@reelforge/contracts";
import { z } from "zod";

const fields = z.object(ShotSpecSchema.shape).omit({
  id: true,
  workspaceId: true,
  runId: true,
  ordinal: true,
  version: true,
  schemaVersion: true,
});

// The provider describes the scenes. It cannot assign persistence identity.
export const DirectorShotsSchema = z.array(fields).min(1);

export function directorShotSchema(version: 2 | 3): z.ZodType {
  return version === 2 ? PlanningShotsSchema : DirectorShotsSchema;
}

function shotId(runId: string, ordinal: number): string {
  const hash = createHash("sha256").update(`reelforge:shot:v1:${runId}:${ordinal}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x80; // RFC 9562 application-defined UUID v8.
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const id = hash.subarray(0, 16).toString("hex");
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

export function materializeDirectorShots(
  output: unknown,
  owner: { workspaceId: string; runId: string },
  version: 2 | 3,
): ShotSpec[] {
  // Retain the exact identity of already accepted V2 receipts.
  if (version === 2) return PlanningShotsSchema.parse(output);
  return PlanningShotsSchema.parse(
    DirectorShotsSchema.parse(output).map((shot, ordinal) => ({
      ...shot,
      ...owner,
      id: shotId(owner.runId, ordinal),
      ordinal,
      version: 1,
      schemaVersion: "1.0",
    })),
  );
}
