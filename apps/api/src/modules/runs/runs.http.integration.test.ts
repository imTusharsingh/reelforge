import "reflect-metadata";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { randomBytes, randomUUID } from "node:crypto";
import { assertFinalRedirect } from "./runs.http-media-redirect.fixture.js";
import { assertOwnerReportedTextEvidence } from "./runs.http-text-evidence.fixture.js";
import { TokenVault } from "../social-accounts/token-vault.js";
import { reclaimProviderKeys, runProviderKeyPins } from "../openai/provider-key-version.js";
import { ProviderKeys } from "../openai/provider-keys.js";
import { RunsModule } from "./runs.module.js";
import { RunsService } from "./runs.service.js";
import { RunsController } from "./runs.controller.js";
import { RunsArtifacts } from "./runs.artifacts.js";
import { RunsControl } from "./runs.control.js";
import { RunsStore } from "./runs.store.js";
import type { Artifact } from "./runs.types.js";
import { WorkspaceService } from "../workspace/workspace.service.js";
import { WorkspaceRepository } from "../workspace/workspace.repository.js";
import { hashSessionToken } from "../identity/auth.crypto.js";
import { generateClips, generating, runsFixture, type Tenant } from "./runs.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("V3 run HTTP boundary", () => {
  const fixture = runsFixture();
  let t: Tenant, other: Tenant, app: INestApplication;
  let keys: ProviderKeys;
  const key = "AIza" + "aB1".repeat(12);
  let artifact: Artifact, artifactStepId: string, artifactRunId: string;
  const token = randomUUID();
  afterEach(() => vi.unstubAllEnvs());
  beforeAll(async () => {
    t = await fixture.tenant("L2", 30);
    other = await fixture.tenant("L2", 45, null, false);
    artifactRunId = (await t.runs.create(t.context, t.brief.id, randomUUID())).id;
    artifact = await t.artifacts.put(t.context, "clips", Buffer.from("fixture clip"), "video/mp4");
    const step = await t.store.scoped(t.context).videoRunStep.create({
      data: {
        workspaceId: t.context.workspaceId,
        runId: artifactRunId,
        key: "shot-0",
        state: "SUCCEEDED",
        idempotencyKey: randomUUID(),
        input: {},
        output: { storageArtifacts: [artifact] },
      },
    });
    artifactStepId = step.id;
    await t.db.session.create({
      data: {
        userId: t.context.userId,
        tokenHash: hashSessionToken(token),
        expiresAt: new Date(Date.now() + 86400000),
      },
    });
    keys = new ProviderKeys(t.db, new TokenVault(randomBytes(32).toString("base64url")));
    await keys.write(t.context, "gemini", { key });
    const module = await Test.createTestingModule({ imports: [RunsModule] })
      .overrideProvider("DATABASE")
      .useValue(t.db)
      .overrideProvider(RunsStore)
      .useValue(t.store)
      .overrideProvider(ProviderKeys)
      .useValue(keys)
      .overrideProvider(RunsArtifacts)
      .useValue(t.artifacts)
      .overrideProvider(RunsControl)
      .useValue(t.control)
      .overrideProvider(WorkspaceService)
      .useValue(new WorkspaceService(t.db, new WorkspaceRepository(t.db)))
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix("api/v1");
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
  });
  it("returns 202 with a durable id even when provider submission would never resolve", async () => {
    const submit = vi
      .spyOn(t.generation.provider, "submit")
      .mockImplementation(() => new Promise(() => undefined));
    const result = await request(app.getHttpServer() as never)
      .post("/api/v1/runs")
      .set("Authorization", `Bearer ${token}`)
      .send({
        workspaceId: t.context.workspaceId,
        channelBriefId: t.brief.id,
        idempotencyKey: randomUUID(),
      })
      .timeout(3000)
      .expect(202);
    expect(result.body.id).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
    submit.mockRestore();
    await request(app.getHttpServer() as never)
      .get(`/api/v1/runs/${result.body.id}?workspaceId=${t.context.workspaceId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
  });
  it("blocks the HTTP request before creating a run when only a server key exists", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("GEMINI_API_KEY", key);
    const idempotencyKey = randomUUID();
    await keys.remove(t.context, "gemini");
    try {
      const response = await request(app.getHttpServer() as never)
        .post("/api/v1/runs")
        .set("Authorization", `Bearer ${token}`)
        .send({
          workspaceId: t.context.workspaceId,
          channelBriefId: t.brief.id,
          idempotencyKey,
        })
        .expect(409);
      expect(response.body).toMatchObject({ code: "WORKSPACE_GEMINI_KEY_REQUIRED" });
      expect(
        await t.store.scoped(t.context).videoRun.findFirst({ where: { idempotencyKey } }),
      ).toBeNull();
    } finally {
      await keys.write(t.context, "gemini", { key });
    }
  });
  it("pins credential versions on admission and preserves older ones through replacement and removal", async () => {
    const nextKey = "AIza" + "bC2".repeat(12);
    const service = app.get(RunsService);
    const first = await service.create(t.context, t.brief.id, randomUUID());
    const firstPins = runProviderKeyPins(first.inputSnapshot);
    expect(firstPins?.gemini).toMatch(/^[a-f0-9]{64}$/);
    expect(firstPins?.xai).toBeNull();
    expect(JSON.stringify(first.inputSnapshot)).not.toContain(key);
    try {
      await keys.write(t.context, "gemini", { key: nextKey });
      const second = await service.create(t.context, t.brief.id, randomUUID());
      const secondPins = runProviderKeyPins(second.inputSnapshot);
      expect(secondPins?.gemini).not.toBe(firstPins?.gemini);
      await keys.remove(t.context, "gemini");
      expect(await keys.resolve(t.context, "gemini")).toBeUndefined();
      expect(
        await keys.resolve({ ...t.context, role: "EDITOR" }, "gemini", firstPins!.gemini),
      ).toBe(key);
      await expect(
        keys.resolve({ ...t.context, role: "VIEWER" }, "gemini", firstPins!.gemini),
      ).rejects.toThrow("Editor permission");
      await reclaimProviderKeys(t.db, t.context.workspaceId);
      expect(await keys.resolve(t.context, "gemini", secondPins!.gemini)).toBe(nextKey);
      await t.control.cancel(t.context, second.id);
      await reclaimProviderKeys(t.db, t.context.workspaceId);
      await expect(keys.resolve(t.context, "gemini", secondPins!.gemini)).rejects.toThrow(
        "saved provider key",
      );
      expect(await keys.resolve(t.context, "gemini", firstPins!.gemini)).toBe(key);
      await expect(keys.resolve(other.context, "gemini", firstPins!.gemini)).rejects.toThrow(
        "saved provider key",
      );
    } finally {
      await keys.write(t.context, "gemini", { key });
    }
  });
  it("queues concurrent Shorts that pin a workspace key for the first time", async () => {
    const service = app.get(RunsService);
    await keys.write(t.context, "gemini", { key });
    const [left, right] = await Promise.all([
      service.create(t.context, t.brief.id, randomUUID()),
      service.create(t.context, t.brief.id, randomUUID()),
    ]);
    const pinned = runProviderKeyPins(left.inputSnapshot);
    expect(pinned?.gemini).toMatch(/^[a-f0-9]{64}$/);
    expect(runProviderKeyPins(right.inputSnapshot)).toEqual(pinned);
    expect(left.id).not.toBe(right.id);
    expect(
      await t.db.providerKeyVersion.count({
        where: { workspaceId: t.context.workspaceId, providerId: "gemini", id: pinned!.gemini },
      }),
    ).toBe(1);
  });
  it("enforces authentication, workspace membership, UUID and body validation", async () => {
    await request(app.getHttpServer() as never)
      .post("/api/v1/runs")
      .send({})
      .expect(401);
    await request(app.getHttpServer() as never)
      .post("/api/v1/runs")
      .set("Authorization", `Bearer ${token}`)
      .send({})
      .expect(400);
    await request(app.getHttpServer() as never)
      .get(`/api/v1/runs/${other.run.id}?workspaceId=${other.context.workspaceId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(403);
    await request(app.getHttpServer() as never)
      .get(`/api/v1/runs/nope?workspaceId=${t.context.workspaceId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(400);
  });
  it("records owner-recovered text evidence without marking it verified", async () => {
    const receiptTenant = await fixture.tenant("L2", 30);
    await assertOwnerReportedTextEvidence(app, receiptTenant, other.context.userId, token);
  });
  it("returns only a private revision probe, scoped to the session and workspace", async () => {
    const get = (
      runId: string,
      workspaceId: string,
    ): ReturnType<ReturnType<typeof request>["get"]> =>
      request(app.getHttpServer() as never).get(
        `/api/v1/runs/${runId}/progress?workspaceId=${workspaceId}`,
      );
    await get(artifactRunId, t.context.workspaceId).expect(401);
    await get(other.run.id, other.context.workspaceId)
      .set("Authorization", `Bearer ${token}`)
      .expect(403);
    await get(other.run.id, t.context.workspaceId)
      .set("Authorization", `Bearer ${token}`)
      .expect(404);
    const ok = await get(artifactRunId, t.context.workspaceId)
      .set("Authorization", `Bearer ${token}`)
      .expect("Cache-Control", "private, no-store")
      .expect(200);
    expect(ok.body).toEqual({ revision: 1, quiet: false });
  });
  it("redirects a signed final video only after authenticating and resolving its run", async () => {
    await assertFinalRedirect(app, t, artifactRunId, token);
  });
  it("validates SSE cursors and supports read and control controller boundaries", async () => {
    const controller = app.get(RunsController);
    const req = { principal: { userId: t.context.userId, sessionId: randomUUID() } };
    await expect(
      controller.events(req as never, t.run.id, t.context.workspaceId, "bad", undefined),
    ).rejects.toThrow();
    await expect(
      controller.events(
        req as never,
        t.run.id,
        t.context.workspaceId,
        undefined,
        "9007199254740992",
      ),
    ).rejects.toThrow();
    const httpRuns = app.get(RunsService);
    const transport = httpRuns.events;
    httpRuns.events = null;
    await expect(
      controller.events(req as never, t.run.id, t.context.workspaceId, undefined, "0"),
    ).rejects.toThrow();
    httpRuns.events = transport;
    await expect(
      controller.reshoot(req as never, t.run.id, "-1", t.context.workspaceId, randomUUID()),
    ).rejects.toThrow();
    await expect(
      controller.resume(req as never, t.run.id, t.context.workspaceId),
    ).rejects.toThrow();
    await expect(
      controller.approve(req as never, t.run.id, t.context.workspaceId),
    ).rejects.toThrow();
    await expect(
      controller.reedit(req as never, t.run.id, t.context.workspaceId),
    ).rejects.toThrow();
  });
  it("serves checksum-addressed signed artifacts with tenant and expiry checks", async () => {
    const url = t.artifacts.sign(t.context, artifactRunId, artifactStepId, artifact);
    await request(app.getHttpServer() as never)
      .get(url)
      .set("Authorization", `Bearer ${token}`)
      .timeout(3000)
      .expect("Content-Type", "video/mp4")
      .expect(200);
    await request(app.getHttpServer() as never)
      .get(url.replace(/signature=[a-f0-9]+/, "signature=bad"))
      .set("Authorization", `Bearer ${token}`)
      .timeout(3000)
      .expect(403);
    const parsed = new URL(url, "http://fixture.invalid");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now - 6 * 60_000);
    let expiredUrl: string;
    try {
      expiredUrl = t.artifacts.sign(t.context, artifactRunId, artifactStepId, artifact);
    } finally {
      clock.mockRestore();
    }
    const expired = new URL(expiredUrl, "http://fixture.invalid");
    expect(Number(expired.searchParams.get("expires"))).toBe(now - 60_000);
    await request(app.getHttpServer() as never)
      .get(expiredUrl)
      .set("Authorization", `Bearer ${token}`)
      .timeout(3000)
      .expect(403);

    const otherUrl = new URL(
      t.artifacts.sign(other.context, artifactRunId, artifactStepId, artifact),
      "http://fixture.invalid",
    );
    await expect(
      t.artifacts.get(
        other.context,
        artifactRunId,
        artifactStepId,
        artifact.checksumSha256,
        Number(otherUrl.searchParams.get("expires")),
        otherUrl.searchParams.get("signature")!,
      ),
    ).rejects.toThrow("Run not found");
    expect(t.artifacts.views(t.context, artifactRunId, artifactStepId, [{ bad: true }])).toEqual(
      [],
    );
    await t.storage.putObject({
      workspaceId: t.context.workspaceId,
      objectKey: artifact.objectKey,
      body: Buffer.from("corruption"),
      contentType: artifact.contentType,
    });
    await expect(
      t.artifacts.get(
        t.context,
        artifactRunId,
        artifactStepId,
        artifact.checksumSha256,
        Number(parsed.searchParams.get("expires")),
        parsed.searchParams.get("signature")!,
      ),
    ).rejects.toThrow("integrity validation");
  });
  it("serves the generated clip and replays its HTTP reshoot after returning to CRITIC", async () => {
    expect((await generating(t)).state).toBe("GENERATING");
    vi.spyOn(t.generation.provider, "estimate").mockReturnValue(40);
    await generateClips(t);
    const step = await t.store.scoped(t.context).videoRunStep.findFirstOrThrow({
      where: { runId: t.run.id, key: "shot-0", state: "SUCCEEDED" },
    });
    const [clip] = t.artifacts.descriptors(step.output);
    expect(clip?.kind).toBe("clips");
    const expected = Buffer.from(
      JSON.stringify({ fixture: true, providerJobId: step.providerJobId }),
    );
    await request(app.getHttpServer() as never)
      .get(t.artifacts.sign(t.context, t.run.id, step.id, clip!))
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
        response.on("error", callback);
      })
      .timeout(3000)
      .expect("Content-Type", "video/mp4")
      .expect(200)
      .expect(({ body }) => expect(body).toEqual(expected));
    const parent = t.runs.job(t.context, t.run.id);
    await t.engine.process(parent);
    await t.engine.process({ ...parent, assembly: true });
    const path = `/api/v1/runs/${t.run.id}/reshoot/0?workspaceId=${t.context.workspaceId}`;
    const command = (url: string): request.Test =>
      request(app.getHttpServer() as never)
        .post(url)
        .set("Authorization", `Bearer ${token}`);
    await command(path).expect(400);
    const bound = `${path}&sourceStepId=${step.id}`;
    const submit = vi.spyOn(t.generation.provider, "submit");
    const accepted = await command(bound).expect(201);
    expect(accepted.body.stepId).toBeTruthy();
    await generateClips(t);
    await t.engine.process(parent);
    await t.engine.process({ ...parent, assembly: true });
    expect((await t.store.get(t.context, t.run.id)).state).toBe("CRITIC");
    await command(bound).expect(201, accepted.body);
    expect(await t.db.videoRunStep.count({ where: { runId: t.run.id, key: "shot-0" } })).toBe(2);
    expect(submit).toHaveBeenCalledOnce();
  }, 15000);
});
