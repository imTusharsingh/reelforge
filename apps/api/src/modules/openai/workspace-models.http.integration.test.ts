import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { defaultProviderModels, providerModelOptions } from "@reelforge/ai-providers";
import { createDatabaseClient } from "@reelforge/database";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashSessionToken } from "../identity/auth.crypto.js";
import { IdentityModule } from "../identity/identity.module.js";
import { WorkspaceModule } from "../workspace/workspace.module.js";
import { WorkspaceModels } from "./workspace-models.js";
import { WorkspaceModelsController } from "./workspace-models.controller.js";

const url = process.env.DATABASE_URL;
const workspace = randomUUID();
const otherWorkspace = randomUUID();
const users = Object.fromEntries(
  (["OWNER", "EDITOR", "VIEWER"] as const).map((role) => [
    role,
    { id: randomUUID(), token: randomUUID() },
  ]),
) as Record<"OWNER" | "EDITOR" | "VIEWER", { id: string; token: string }>;
const route = (workspaceId: string): string => `/api/v1/workspaces/${workspaceId}/providers/models`;
const defaults = {
  selected: defaultProviderModels,
  defaults: defaultProviderModels,
  options: providerModelOptions,
};

describe.skipIf(!url)("HTTP workspace model settings", () => {
  const db = createDatabaseClient(url ?? "postgresql://unused");
  let app: INestApplication;
  let models: WorkspaceModels;

  beforeAll(async () => {
    await db.workspace.createMany({
      data: [
        { id: workspace, name: "Workspace one" },
        { id: otherWorkspace, name: "Workspace two" },
      ],
    });
    await db.user.createMany({
      data: Object.values(users).map(({ id }) => ({ id, email: `${id}@model-settings.invalid` })),
    });
    await db.workspaceMembership.createMany({
      data: Object.entries(users).map(([role, user]) => ({
        workspaceId: workspace,
        userId: user.id,
        role: role as keyof typeof users,
      })),
    });
    await db.session.createMany({
      data: Object.values(users).map(({ id, token }) => ({
        userId: id,
        tokenHash: hashSessionToken(token),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })),
    });
    const module = await Test.createTestingModule({
      imports: [IdentityModule, WorkspaceModule],
      controllers: [WorkspaceModelsController],
      providers: [WorkspaceModels],
    })
      .overrideProvider("DATABASE")
      .useValue(db)
      .compile();
    models = module.get(WorkspaceModels);
    app = module.createNestApplication();
    app.setGlobalPrefix("api/v1");
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await db.workspace.deleteMany({ where: { id: { in: [workspace, otherWorkspace] } } });
    await db.user.deleteMany({ where: { id: { in: Object.values(users).map(({ id }) => id) } } });
    await db.$disconnect();
  });

  function client(): ReturnType<typeof request> {
    return request(app.getHttpServer());
  }

  it("returns defaults and the curated options to all authorized members", async () => {
    for (const user of Object.values(users)) {
      await client()
        .get(route(workspace))
        .set("Authorization", `Bearer ${user.token}`)
        .expect(200, defaults);
    }
    await client().get(route(workspace)).expect(401);
    await client()
      .get(route("invalid"))
      .set("Authorization", `Bearer ${users.OWNER.token}`)
      .expect(400);
    await client()
      .get(route(otherWorkspace))
      .set("Authorization", `Bearer ${users.OWNER.token}`)
      .expect(403);
  });

  it("persists a full allowlisted selection only for the live owner and selected tenant", async () => {
    for (const user of [users.EDITOR, users.VIEWER]) {
      await client()
        .put(route(workspace))
        .set("Authorization", `Bearer ${user.token}`)
        .send(defaultProviderModels)
        .expect(403);
    }
    await client()
      .put(route(otherWorkspace))
      .set("Authorization", `Bearer ${users.OWNER.token}`)
      .send(defaultProviderModels)
      .expect(403);
    expect(
      (await db.workspace.findUniqueOrThrow({ where: { id: otherWorkspace } })).providerModels,
    ).toBeNull();
    await client()
      .put(route(workspace))
      .set("Authorization", `Bearer ${users.OWNER.token}`)
      .send(defaultProviderModels)
      .expect(200, defaults);
    expect(
      (await db.workspace.findUniqueOrThrow({ where: { id: workspace } })).providerModels,
    ).toEqual(defaultProviderModels);
    await client()
      .get(route(workspace))
      .set("Authorization", `Bearer ${users.VIEWER.token}`)
      .expect(200, defaults);
  });

  it("rejects partial, unpriced, cross-capability and unknown values without rewriting settings", async () => {
    const token = `Bearer ${users.OWNER.token}`;
    const baseline = await db.workspace.findUniqueOrThrow({ where: { id: workspace } });
    for (const invalid of [
      { text: defaultProviderModels.text },
      { ...defaultProviderModels, video: "unpriced-test-model" },
      { ...defaultProviderModels, tts: defaultProviderModels.text },
      { ...defaultProviderModels, arbitrary: defaultProviderModels.video },
    ]) {
      const result = await client()
        .put(route(workspace))
        .set("Authorization", token)
        .send(invalid)
        .expect(400);
      expect(result.body).toMatchObject({ code: "PROVIDER_MODELS_INVALID" });
    }
    expect(
      (await db.workspace.findUniqueOrThrow({ where: { id: workspace } })).providerModels,
    ).toEqual(baseline.providerModels);
  });

  it("fails closed on an invalid stored selection instead of silently changing paid routing", async () => {
    const context = { workspaceId: workspace, userId: users.OWNER.id, role: "OWNER" as const };
    try {
      await db.workspace.update({
        where: { id: workspace },
        data: { providerModels: { ...defaultProviderModels, text: "unsupported-selection" } },
      });
      await expect(db.$transaction((tx) => models.resolve(context, tx))).rejects.toMatchObject({
        response: { code: "WORKSPACE_PROVIDER_MODELS_INVALID" },
      });
      await client()
        .get(route(workspace))
        .set("Authorization", `Bearer ${users.OWNER.token}`)
        .expect(200, { ...defaults, needsRepair: true });
      await client()
        .put(route(workspace))
        .set("Authorization", `Bearer ${users.OWNER.token}`)
        .send(defaultProviderModels)
        .expect(200, defaults);
      await expect(db.$transaction((tx) => models.resolve(context, tx))).resolves.toEqual(
        defaultProviderModels,
      );
    } finally {
      await db.workspace.update({
        where: { id: workspace },
        data: { providerModels: defaultProviderModels },
      });
    }
  });

  it("cannot persist with revoked ownership or against an archived workspace", async () => {
    const stale = { workspaceId: workspace, userId: users.EDITOR.id, role: "OWNER" as const };
    await expect(models.write(stale, defaultProviderModels)).rejects.toMatchObject({ status: 403 });
    const context = { workspaceId: workspace, userId: users.OWNER.id, role: "OWNER" as const };
    await db.workspace.update({ where: { id: workspace }, data: { archivedAt: new Date() } });
    try {
      await expect(models.write(context, defaultProviderModels)).rejects.toMatchObject({
        status: 403,
      });
      await expect(models.resolve(context)).rejects.toMatchObject({ status: 403 });
      await client()
        .get(route(workspace))
        .set("Authorization", `Bearer ${users.OWNER.token}`)
        .expect(403);
    } finally {
      await db.workspace.update({ where: { id: workspace }, data: { archivedAt: null } });
    }
  });
});
