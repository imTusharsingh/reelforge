import { createHash, randomUUID } from "node:crypto";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createDatabaseClient } from "@reelforge/database";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { IdentityModule } from "./identity.module.js";
import { csrfMiddleware } from "./csrf.middleware.js";
import { hashSessionToken } from "./auth.crypto.js";
import { WorkspaceModule } from "../workspace/workspace.module.js";

const databaseUrl = process.env.DATABASE_URL;
const origin = "https://studio.example";
const clientId = "test.apps.googleusercontent.com";
const prefix = randomUUID();
const password = "long-sample-password";
const keys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test" };
const fetchKeys = vi.fn(async (): Promise<Response> => Response.json({ keys: [jwk] }));
const address = (name: string): string => `${prefix}-${name}@example.test`;
function credential(sub: string, email: string): Promise<string> {
  return new SignJWT({ sub, email, email_verified: true })
    .setProtectedHeader({ kid: "test", alg: "RS256" })
    .setAudience(clientId)
    .setIssuer("https://accounts.google.com")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(keys.privateKey);
}

function sessionCookies(response: request.Response): string[] {
  const header: unknown = response.headers["set-cookie"];
  if (!Array.isArray(header) || !header.every((c): c is string => typeof c === "string"))
    throw new Error("Missing session cookies");
  return header;
}

describe.skipIf(!databaseUrl)("Google sign-in HTTP and account lifecycle", () => {
  const db = createDatabaseClient(databaseUrl ?? "postgresql://unused");
  const sourceIp = `fd00::${prefix.slice(0, 4)}:${prefix.slice(4, 8)}`;
  // Force at least two transactions past the initial lookup before the first
  // insert. One must roll back its unique violation and resolve the winner.
  const arrivals = Promise.withResolvers<void>();
  let creates = 0;
  const racingDb = db.$extends({
    query: {
      user: {
        async create({ args, query }) {
          if (args.data.email === address("new")) {
            if (++creates === 2) arrivals.resolve();
            await arrivals.promise;
          }
          return query(args);
        },
      },
    },
  });
  let app: NestExpressApplication;
  let workspaceId: string | undefined;
  const api = (): ReturnType<typeof request> => request(app.getHttpServer());
  function post(path: string, cookies = "reelforge_csrf=app; g_csrf_token=gis"): request.Test {
    return api()
      .post("/api/v1/" + path)
      .set("Origin", origin)
      .set("Cookie", cookies)
      .set("X-Forwarded-For", sourceIp)
      .set("X-CSRF-Token", "app");
  }
  const google = (token: string): request.Test =>
    post("auth/google").send({ credential: token, g_csrf_token: "gis" });
  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchKeys);
    vi.stubEnv("WEB_APP_ORIGIN", origin);
    const module = await Test.createTestingModule({ imports: [IdentityModule, WorkspaceModule] })
      .overrideProvider("DATABASE")
      .useValue(racingDb)
      .compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.setGlobalPrefix("api/v1");
    app.set("trust proxy", "loopback");
    app.use(csrfMiddleware);
    await app.init();
  });
  beforeEach(() => {
    vi.stubEnv("GOOGLE_OAUTH_WEB_CLIENT_ID", clientId);
    vi.stubEnv("AUTH_SIGNUP_ENABLED", "true");
  });
  afterAll(async () => {
    await app?.close();
    if (workspaceId) await db.workspace.delete({ where: { id: workspaceId } });
    const users = await db.user.findMany({
      where: { email: { startsWith: prefix } },
      select: { id: true },
    });
    await db.authEvent.deleteMany({ where: { userId: { in: users.map((user) => user.id) } } });
    await db.user.deleteMany({ where: { email: { startsWith: prefix } } });
    await db.$disconnect();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  it("disables verification and public configuration without any Google request", async () => {
    vi.stubEnv("GOOGLE_OAUTH_WEB_CLIENT_ID", "");
    await api().get("/api/v1/auth/google/config").expect(200, { clientId: null });
    await api()
      .post("/api/v1/auth/google")
      .send({})
      .expect(503)
      .expect(({ body }) => expect(body.code).toBe("GOOGLE_SIGNIN_DISABLED"));
    expect(fetchKeys).not.toHaveBeenCalled();
  });
  it("requires both double submits and the configured browser origin before verification", async () => {
    for (const [cookie, field] of [
      ["g_csrf_token=other", "gis"],
      ["", "gis"],
      ["g_csrf_token=gis", undefined],
    ]) {
      await post("auth/google", `reelforge_csrf=app; ${cookie}`)
        .send({ credential: "unused", g_csrf_token: field })
        .expect(403)
        .expect(({ body }) => expect(body.code).toBe("CSRF_TOKEN_INVALID"));
    }
    await google("unused")
      .set("Origin", "https://foreign.example")
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("CSRF_ORIGIN_INVALID"));
    await google("unused").set("X-CSRF-Token", "wrong").expect(403);
    expect(fetchKeys).not.toHaveBeenCalled();
  });
  it("shares the source limit with password login before fetching keys", async () => {
    const ip = sourceIp + ":1";
    const key = "login:source:" + createHash("sha256").update(ip).digest("hex");
    await db.$executeRaw`INSERT INTO "AccountEmailLimit" ("key","count","expiresAt")
      VALUES (${key}, 30, now() + interval '1 minute')`;
    try {
      await google("unused")
        .set("X-Forwarded-For", ip)
        .expect(429)
        .expect(({ body }) => expect(body.code).toBe("TOO_MANY_ATTEMPTS"));
      await post("auth/login")
        .set("X-Forwarded-For", ip)
        .send({ email: address("limit"), password })
        .expect(429);
      expect(fetchKeys).not.toHaveBeenCalled();
    } finally {
      await db.$executeRaw`DELETE FROM "AccountEmailLimit" WHERE "key" = ${key}`;
    }
  });
  it("links a verified normalized email, preserves password access and session cookie policy", async () => {
    const email = address("link");
    const account = await post("auth/register").send({ email, password }).expect(201);
    vi.stubEnv("AUTH_SIGNUP_ENABLED", "false");
    const googleLogin = await google(await credential(prefix + "link", email.toUpperCase())).expect(
      201,
    );
    const passwordLogin = await post("auth/login").send({ email, password }).expect(201);
    expect(googleLogin.body).toEqual(account.body);
    const flags = (response: request.Response): string[] =>
      sessionCookies(response).map((v) => v.replace(/=[^;]*/, "=value"));
    expect(flags(googleLogin)).toEqual(flags(passwordLogin));
    const session = sessionCookies(googleLogin)[0]!.split(";")[0]!;
    const record = await db.session.findUniqueOrThrow({
      where: { tokenHash: hashSessionToken(session.split("=")[1]!) },
    });
    expect(record.expiresAt.getTime() - record.createdAt.getTime()).toBeCloseTo(30 * 86400000, -4);
    await api().get("/api/v1/auth/me").set("Cookie", session).expect(200);
    expect((await db.user.findUniqueOrThrow({ where: { email } })).emailVerifiedAt).toBeInstanceOf(
      Date,
    );
    await google(await credential(prefix + "another", email)).expect(409);
    await db.user.update({ where: { email }, data: { suspendedAt: new Date() } });
    await google(await credential(prefix + "link", email)).expect(401);
    await post("auth/login").send({ email, password }).expect(401);
    await api().get("/api/v1/auth/me").set("Cookie", session).expect(401);
  });
  it("rejects unknown emails when signup is closed", async () => {
    vi.stubEnv("AUTH_SIGNUP_ENABLED", "false");
    const email = address("closed");
    await google(await credential(prefix + "closed", email))
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("SIGNUP_CLOSED"));
    await post("auth/register").send({ email, password }).expect(403);
    expect(await db.user.count({ where: { email } })).toBe(0);
  });
  it("converges on one user and link under first-login races, then uses ordinary workspace onboarding", async () => {
    const sub = prefix + "concurrent";
    const email = address("new");
    const token = await credential(sub, email);
    const [first, ...retries] = await Promise.all(
      Array.from({ length: 4 }, () => google(token).expect(201)),
    );
    const userId: string = first!.body.userId;
    expect(creates).toBeGreaterThanOrEqual(2);
    expect(retries.every((r) => r.body.userId === userId)).toBe(true);
    expect(await db.authEvent.count({ where: { userId, eventType: "auth.google_linked" } })).toBe(
      1,
    );
    expect(await db.authEvent.count({ where: { userId, eventType: "auth.registered" } })).toBe(1);
    const cookies = sessionCookies(first!)
      .map((c) => c.split(";")[0]!)
      .join("; ");
    await api().get("/api/v1/workspaces").set("Cookie", cookies).expect(200, []);
    const csrf = /reelforge_csrf=([^;]+)/.exec(cookies)![1]!;
    const workspace = await post("workspaces", cookies)
      .set("X-CSRF-Token", csrf)
      .send({ name: "Studio" })
      .expect(201);
    workspaceId = workspace.body.id;
    await api()
      .get("/api/v1/workspaces")
      .set("Cookie", cookies)
      .expect(200)
      .expect(({ body }) =>
        expect(body).toEqual([expect.objectContaining({ id: workspaceId, role: "OWNER" })]),
      );
    const otherEmail = address("unrelated");
    const other = await post("auth/register").send({ email: otherEmail, password }).expect(201);
    expect(other.body.userId).not.toBe(userId);
    const changed = await google(await credential(sub, otherEmail)).expect(201);
    expect(changed.body.userId).toBe(userId);
    expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).email).toBe(email);
  });
});
