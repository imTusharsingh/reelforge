import { z } from "zod";
import { fargateConfig, fargateTaskArn } from "./fargate-render.js";
import { writerDeclaration } from "./render-task-protocol.js";

const label = z.string().trim().min(1).max(240);
const normalizedStop = z.strictObject({
  workspaceId: z.uuid(),
  runId: z.uuid(),
  stageId: z.uuid(),
  attemptId: z.uuid(),
  inputChecksumSha256: z.hash("sha256"),
  admittedAt: z.iso.datetime(),
  taskArn: fargateTaskArn,
  cluster: fargateConfig.shape.cluster,
  taskDefinition: fargateConfig.shape.taskDefinition,
  startedBy: z.uuid(),
  actor: label,
  reference: label,
  observedAt: z.iso.datetime({ offset: true }),
  lastStatus: z.literal("STOPPED"),
});
const closure = {
  drainReference: label,
  writesDrainedAt: z.iso.datetime({ offset: true }),
};
export const proofSchema = z.discriminatedUnion("source", [
  normalizedStop.extend({ source: z.literal("ecs-terminal-record") }),
  normalizedStop.extend({
    source: z.literal("operator-legacy-drain"),
    ...closure,
  }),
  normalizedStop.extend({
    source: z.literal("operator-publication-disposition"),
    ...closure,
    image: writerDeclaration.shape.image,
    disposition: z.enum(["revoked", "unusable"]),
    dispositionEvidenceSha256: z.hash("sha256"),
  }),
]);
const noDispatch = normalizedStop.omit({ taskArn: true, lastStatus: true }).extend({
  independentReference: label,
  evidenceSha256: z.hash("sha256"),
});
export const nonDispatchProof = z.discriminatedUnion("source", [
  noDispatch.extend({ source: z.literal("operator-legacy-non-dispatch") }),
  noDispatch.extend({
    source: z.literal("operator-render-non-dispatch"),
    image: writerDeclaration.shape.image,
  }),
]);
export type NonDispatchProof = z.infer<typeof nonDispatchProof>;
