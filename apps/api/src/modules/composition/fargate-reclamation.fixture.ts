import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect } from "vitest";
import type { Tenant } from "../runs/runs.fixture.js";
import type { Run } from "../runs/runs.types.js";

export async function verifyArchiveReclaim(
  t: Tenant,
  run: Run,
  attemptId: string,
  keys: string[],
): Promise<void> {
  await t.control.cancel(t.context, run.id);
  await t.db.runRenderTask.update({
    where: { attemptId: attemptId },
    data: { reapedAt: new Date() },
  });
  const query = await readFile(
    new URL("../../../../../infra/render-output-reclamation.sql", import.meta.url),
    "utf8",
  );
  const oldShared = `runs/permanent/${"a".repeat(64)}`;
  await t.storage.putObject({
    workspaceId: run.workspaceId,
    objectKey: oldShared,
    contentType: "video/mp4",
    body: Buffer.from("keep"),
  });
  const sibling = await t.runs.create(t.context, t.brief.id, randomUUID());
  const keep = keys[0]!;
  await t.db.videoRunStep.create({
    data: {
      workspaceId: run.workspaceId,
      runId: sibling.id,
      key: "fixture-retained-output",
      state: "SUCCEEDED",
      input: {},
      output: { storageArtifacts: [{ objectKey: oldShared }] },
      artifacts: [{ objectKey: keep }],
      idempotencyKey: randomUUID(),
    },
  });
  const candidates = await t.db.$queryRawUnsafe<{ object_key: string }[]>(
    query,
    run.workspaceId,
    run.id,
    [...keys, oldShared],
  );
  expect(candidates.map(({ object_key }) => object_key).sort()).toEqual(
    keys.filter((key) => key !== keep).sort(),
  );
  await t.db.videoRun.update({
    where: { id: run.id },
    data: { state: "PUBLISHED", pauseReason: "PUBLISH_DRY_RUN" },
  });
  await expect(
    t.db.$queryRawUnsafe(query, run.workspaceId, run.id, [...keys, oldShared]),
  ).resolves.toEqual(candidates);
  for (const { object_key } of candidates)
    await t.storage.deleteObject({ workspaceId: run.workspaceId, objectKey: object_key });
  await expect(
    t.storage.getObject({ workspaceId: run.workspaceId, objectKey: keep }),
  ).resolves.toBeInstanceOf(Buffer);
  await expect(
    t.storage.getObject({ workspaceId: run.workspaceId, objectKey: oldShared }),
  ).resolves.toEqual(Buffer.from("keep"));
}
