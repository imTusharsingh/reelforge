import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { RunsArtifacts } from "./runs.artifacts.js";
import type { RunsStore } from "./runs.store.js";

it("serves a signed successful shot keyframe but not a nested artifact on unrelated steps", async () => {
  const context = { workspaceId: randomUUID(), userId: randomUUID(), role: "VIEWER" as const };
  const step = { key: "media:keyframe:2:v1", state: "SUCCEEDED" as const, output: {} };
  const findFirst = vi.fn().mockResolvedValue(step);
  const storage = { putObject: vi.fn(), getObject: vi.fn(), deleteObject: vi.fn() };
  const store = {
    get: vi.fn(),
    scoped: (): { videoRunStep: { findFirst: typeof findFirst } } => ({
      videoRunStep: { findFirst },
    }),
  };
  const media = new RunsArtifacts(storage, store as unknown as RunsStore);
  const body = Buffer.from("fixture frame");
  const poster = await media.put(context, "keyframes", body, "image/jpeg");
  storage.getObject.mockResolvedValue(body);
  step.output = { result: { artifact: poster } };
  expect(media.forStep(step)).toEqual([poster]);
  expect(media.forStep({ ...step, state: "FAILED" })).toEqual([]);
  expect(media.forStep({ ...step, key: "media:narration" })).toEqual([]);
  const runId = randomUUID(),
    stepId = randomUUID();
  const url = new URL(media.sign(context, runId, stepId, poster), "http://localhost");
  await expect(
    media.get(
      context,
      runId,
      stepId,
      poster.checksumSha256,
      Number(url.searchParams.get("expires")),
      url.searchParams.get("signature")!,
    ),
  ).resolves.toMatchObject({ body, contentType: "image/jpeg" });
});
