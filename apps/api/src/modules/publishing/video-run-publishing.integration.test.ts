import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { NOT_STOPPED } from "../admin/emergency-stop.types.js";
import { runsFixture, type Tenant } from "../runs/runs.fixture.js";
import { scheduledPublishingRuns } from "./automation-candidates.js";
import { AutomationSlots } from "./automation-slots.js";
import { PublishingAutomation } from "./automation.service.js";
import type { PublishingService } from "./publishing.service.js";
import { assemblyOutput, replaceManifest } from "../composition/assembly-archive.js";
import type { Artifact } from "../runs/runs.types.js";
import { VideoRunPublishingSource } from "./video-run-publishing-source.js";

const fixture = runsFixture();
afterEach(() => vi.unstubAllEnvs());

async function savedRun(): Promise<{
  t: Tenant;
  service: PublishingAutomation;
  slots: AutomationSlots;
  final: Artifact;
  publishNow: ReturnType<typeof vi.fn>;
  createScheduledPost: ReturnType<typeof vi.fn>;
}> {
  const t = await fixture.tenant();
  const { run, context, db, artifacts } = t;
  const { id: runId, workspaceId, channelId, channelBriefId, channelBriefVersion } = run;
  const final = await artifacts.put(context, "final", Buffer.from("fixture video"), "video/mp4");
  const manifest = await artifacts.put(
    context,
    "manifest",
    Buffer.from(
      JSON.stringify({
        schemaVersion: "1.0",
        workspaceId,
        runId,
        briefId: channelBriefId,
        briefVersion: channelBriefVersion,
        durationSeconds: 30,
        width: 1080,
        height: 1920,
        fps: 24,
        videoCodec: "h264",
        narrationLanguage: "English",
        totalCostMinor: 20,
        videoChecksumSha256: final.checksumSha256,
        words: [{ text: "hello", start: 0, end: 1 }],
        promptVersions: [{ fixture: true }],
        receipts: [
          {
            key: "shot-0",
            providerId: "gemini",
            providerJobId: "fixture",
            modelId: "fixture",
            promptVersion: "1",
            seconds: 5,
            costMinor: 20,
            objectKey: final.objectKey,
            checksumSha256: final.checksumSha256,
            mimeType: "video/mp4",
          },
        ],
      }),
    ),
    "application/json",
  );
  await db.videoRunStep.createMany({
    data: [
      { key: "local:assembly", output: { storageArtifacts: [final, manifest] } },
      {
        key: "CRITIC",
        output: {
          result: {
            recommendation: "REJECT",
            summary: "Low score only",
            gates: {
              score: false,
              policy: true,
              rights: true,
              technical: true,
              budget: true,
              permission: true,
            },
          },
        },
      },
      {
        key: "quality:packaging",
        output: {
          result: {
            packaging: {
              title: "Verified native Short",
              description: "Fixture description",
              tags: ["fixture"],
              coverFrameTimestampMs: 1000,
              containsSyntheticMedia: true,
            },
          },
        },
      },
    ].map((step) => ({
      ...step,
      workspaceId,
      runId,
      state: "SUCCEEDED",
      idempotencyKey: randomUUID(),
      input: {},
    })),
  });
  await db.budgetEnvelope.create({
    data: {
      workspaceId,
      runId,
      targetMinor: 600,
      hardCapMinor: 800,
      baseEstimateMinor: 100,
      reshootReserveMinor: 0,
      spentMinor: 20,
      reservedMinor: 0,
      route: "PRIMARY",
    },
  });
  await db.videoRun.update({ where: { id: runId }, data: { state: "AWAITING_APPROVAL" } });
  await db.socialAccount.create({
    data: {
      workspaceId,
      channelId,
      platform: "YOUTUBE",
      remoteAccountId: randomUUID(),
      displayName: "Test",
      status: "CONNECTED",
      health: "HEALTHY",
    },
  });
  const publishNow = vi.fn();
  const createScheduledPost = vi.fn();
  const slots = new AutomationSlots(db);
  const service = new PublishingAutomation(
    db,
    t.store,
    slots,
    { publishNow, createScheduledPost } as unknown as PublishingService,
    new VideoRunPublishingSource(
      t.store,
      t.storage,
      {
        check: async (): Promise<typeof NOT_STOPPED> => NOT_STOPPED,
      },
      t.artifacts,
    ),
  );
  return { t, service, slots, final, publishNow, createScheduledPost };
}

it.skipIf(!process.env.DATABASE_URL)(
  "hands an approved native render to one dry-run slot without a legacy post or upload",
  async () => {
    const { t, service, final, publishNow, createScheduledPost } = await savedRun();
    const { run, context, db } = t;
    vi.stubEnv("PUBLISH_DRY_RUN", "true");
    await expect(service.prepare(context, run.id)).rejects.toThrow("approval");
    await t.control.approve(context, run.id);
    vi.stubEnv("PUBLISH_DRY_RUN", "false");
    await expect(service.prepare(context, run.id)).rejects.toMatchObject({
      response: { code: "VIDEO_RUN_LIVE_PUBLISHING_UNAVAILABLE" },
    });
    expect(await db.v9PublishSlot.count({ where: { runId: run.id } })).toBe(0);
    vi.stubEnv("PUBLISH_DRY_RUN", "true");
    await expect(service.prepare(context, run.id)).resolves.toMatchObject({ status: "QUEUED" });
    await Promise.all([service.dispatch(context, run.id), service.dispatch(context, run.id)]);
    expect(await db.v9PublishSlot.findMany({ where: { runId: run.id } })).toMatchObject([
      {
        status: "DRY_RUN",
        scheduledPostId: null,
        package: { source: "video_run", videoChecksumSha256: final.checksumSha256 },
      },
    ]);
    expect(await t.store.get(context, run.id)).toMatchObject({
      state: "PUBLISHED",
      pauseReason: "PUBLISH_DRY_RUN",
    });
    expect(await db.runEvent.count({ where: { runId: run.id, type: "publish_dry_run" } })).toBe(1);
    expect(publishNow).not.toHaveBeenCalled();
    expect(createScheduledPost).not.toHaveBeenCalled();
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "retries a pending manifest without losing approval or uploading",
  async () => {
    const { t, service, publishNow, createScheduledPost } = await savedRun();
    const { db, context, run } = t;
    vi.stubEnv("PUBLISH_DRY_RUN", "true");
    await t.control.approve(context, run.id);
    const archive = await db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "local:assembly" },
    });
    const output = assemblyOutput.parse(archive.output);
    await db.videoRunStep.update({
      where: { id: archive.id },
      data: { output: replaceManifest(output, null) },
    });
    const restore = vi.spyOn(t.artifacts, "refreshManifests").mockImplementationOnce(async () => {
      await db.videoRunStep.update({
        where: { id: archive.id },
        data: {
          output: replaceManifest(
            output,
            output.storageArtifacts.find((x) => x.kind === "manifest")!,
          ),
        },
      });
    });
    await service.dispatch(context, run.id);
    expect(restore).toHaveBeenCalledOnce();
    expect(await t.store.get(context, run.id)).toMatchObject({
      state: "SCHEDULED",
      pauseReason: null,
    });
    await service.dispatch(context, run.id);
    expect(await db.v9PublishSlot.findMany({ where: { runId: run.id } })).toMatchObject([
      { status: "DRY_RUN" },
    ]);
    expect(publishNow).not.toHaveBeenCalled();
    expect(createScheduledPost).not.toHaveBeenCalled();
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "does not schedule when the saved MP4 is no longer the approved one",
  async () => {
    const { t, service, final, publishNow } = await savedRun();
    const { run, context, db, storage } = t;
    await t.control.approve(context, run.id);
    vi.stubEnv("PUBLISH_DRY_RUN", "true");
    await storage.deleteObject({ workspaceId: context.workspaceId, objectKey: final.objectKey });
    await expect(service.prepare(context, run.id)).rejects.toThrow();
    await service.dispatch(context, run.id);
    await service.dispatch(context, run.id);
    expect(await t.store.get(context, run.id)).toMatchObject({
      state: "SCHEDULED",
      pauseReason: "PUBLISHING_PACKAGE_INVALID",
    });
    expect(
      await db.runEvent.count({ where: { runId: run.id, type: "publishing_package_invalid" } }),
    ).toBe(1);
    expect(await db.v9PublishSlot.count({ where: { runId: run.id } })).toBe(0);
    expect(publishNow).not.toHaveBeenCalled();
  },
);

it
  .skipIf(!process.env.DATABASE_URL)
  .each(["restored", "no prior slot", "missing MP4", "stale slot", "old cover"] as const)(
  "rechecks an existing publishing block in dry-run mode: %s",
  async (scenario) => {
    const { t, service, slots, final, publishNow, createScheduledPost } = await savedRun();
    const { run, context, db, storage } = t;
    vi.stubEnv("PUBLISH_DRY_RUN", "true");
    await t.control.approve(context, run.id);
    const reserved = scenario === "no prior slot" ? null : await service.prepare(context, run.id);
    // Seed the exact old hold after the manifest has recovered, without bypassing the retry API.
    await db.videoRun.update({
      where: { id: run.id },
      data: { pauseReason: "PUBLISHING_PACKAGE_INVALID" },
    });
    if (scenario === "missing MP4")
      await storage.deleteObject({ workspaceId: context.workspaceId, objectKey: final.objectKey });
    if (scenario === "old cover" && reserved)
      await db.$executeRaw`UPDATE v9_publish_slots SET package = jsonb_set(package, '{coverFrameTimestampMs}', '31000')
        WHERE id = ${reserved.id}::uuid`;
    if (scenario === "stale slot") {
      const reserve = slots.reserve.bind(slots);
      vi.spyOn(slots, "reserve").mockImplementationOnce(async (...args) => {
        const slot = await reserve(...args);
        await db.v9PublishSlot.update({ where: { id: slot.id }, data: { package: {} } });
        return slot;
      });
    }

    const recovered = scenario === "restored" || scenario === "no prior slot";
    if (recovered) await service.retry(context, run.id);
    else await expect(service.retry(context, run.id)).rejects.toThrow();

    expect(await t.store.get(context, run.id)).toMatchObject({
      state: recovered ? "PUBLISHED" : "SCHEDULED",
      pauseReason: recovered ? "PUBLISH_DRY_RUN" : "PUBLISHING_PACKAGE_INVALID",
    });
    expect(await db.v9PublishSlot.findMany({ where: { runId: run.id } })).toMatchObject([
      {
        id: reserved?.id ?? expect.any(String),
        status: recovered ? "DRY_RUN" : "QUEUED",
        scheduledPostId: null,
      },
    ]);
    expect(publishNow).not.toHaveBeenCalled();
    expect(createScheduledPost).not.toHaveBeenCalled();
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "does not simulate a revision that changed after its slot was reserved",
  async () => {
    const { t, service, slots, publishNow } = await savedRun();
    const { run, context, db } = t;
    await t.control.approve(context, run.id);
    vi.stubEnv("PUBLISH_DRY_RUN", "true");
    const reserve = slots.reserve.bind(slots);
    const spy = vi.spyOn(slots, "reserve").mockImplementationOnce(async (...args) => {
      const slot = await reserve(...args);
      await t.store.mutate(context, run.id, "fixture_changed", async () => ({
        value: null,
        payload: {},
      }));
      return slot;
    });

    await service.dispatch(context, run.id);
    expect(spy).toHaveBeenCalledOnce();
    expect(await t.store.get(context, run.id)).toMatchObject({ state: "SCHEDULED" });
    expect(await db.runEvent.count({ where: { runId: run.id, type: "publish_dry_run" } })).toBe(0);
    expect(publishNow).not.toHaveBeenCalled();

    await service.dispatch(context, run.id);
    expect(await db.v9PublishSlot.findMany({ where: { runId: run.id } })).toMatchObject([
      { status: "DRY_RUN" },
    ]);
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "allows the same approved revision to retry after a temporary storage error",
  async () => {
    const { t, service } = await savedRun();
    const { run, context, db, storage } = t;
    await t.control.approve(context, run.id);
    vi.stubEnv("PUBLISH_DRY_RUN", "true");
    vi.spyOn(storage, "getObject").mockRejectedValueOnce(new Error("Temporary storage outage"));
    await service.dispatch(context, run.id);
    expect(await t.store.get(context, run.id)).toMatchObject({
      state: "SCHEDULED",
      pauseReason: null,
    });
    await service.dispatch(context, run.id);
    expect(await db.v9PublishSlot.findMany({ where: { runId: run.id } })).toMatchObject([
      { status: "DRY_RUN" },
    ]);
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "pages oldest-first when the cursor leaves eligibility and skips dry-run-only entries in live mode",
  async () => {
    const { t } = await savedRun();
    const { run, context, db, store } = t;
    const now = new Date();
    const early = new Date(now.getTime() - 1_000);
    const prefix = randomUUID().slice(0, -4);
    const records = Array.from({ length: 103 }, (_, i) => ({
      id: prefix + (102 - i).toString(16).padStart(4, "0"),
      workspaceId: context.workspaceId,
      channelId: run.channelId,
      channelBriefId: run.channelBriefId,
      channelBriefVersion: run.channelBriefVersion,
      requestedAutonomy: "L2" as const,
      effectiveAutonomy: "L2" as const,
      state: "SCHEDULED" as const,
      pauseReason: i === 102 ? "PUBLISHING_PACKAGE_INVALID" : null,
      inputSnapshot: {},
      idempotencyKey: randomUUID(),
      correlationId: randomUUID(),
      createdAt: i < 100 ? early : now,
    }));
    await db.videoRun.createMany({ data: records });
    await db.$executeRaw`UPDATE video_runs SET created_at = created_at + INTERVAL '1 microsecond'
      WHERE workspace_id = ${context.workspaceId}::uuid AND created_at = ${early}`;
    const scoped = store.scoped(context);
    const expected = [...records.slice(0, 100).reverse(), records[101]!, records[100]!].map(
      ({ id }) => id,
    );
    const candidates = scheduledPublishingRuns(scoped, now, true);
    const ids = await takeFirstPage(candidates);
    await db.videoRun.update({ where: { id: ids[99]! }, data: { pauseReason: "BLOCKED" } });
    expect([...ids, ...(await collectCandidates(candidates))]).toEqual(expected);
    await db.videoRunStep.create({
      data: {
        workspaceId: context.workspaceId,
        runId: expected.at(-1)!,
        key: "PACKAGING",
        state: "SUCCEEDED",
        input: {},
        idempotencyKey: randomUUID(),
      },
    });
    expect(await collectCandidates(scheduledPublishingRuns(scoped, now, false))).toEqual([
      expected.at(-1),
    ]);
  },
);

async function collectCandidates(entries: AsyncIterable<string>): Promise<string[]> {
  const ids: string[] = [];
  for await (const id of entries) ids.push(id);
  return ids;
}

async function takeFirstPage(entries: AsyncGenerator<string>): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < 100; i++) {
    const next = await entries.next();
    if (next.done) throw new Error("Expected 100 candidates");
    ids.push(next.value);
  }
  return ids;
}
