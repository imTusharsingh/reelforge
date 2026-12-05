import { createHash, randomUUID } from "node:crypto";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createDatabaseClient } from "@reelforge/database";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { IdentityModule } from "./identity.module.js";
import { csrfMiddleware } from "./csrf.middleware.js";
import { GoogleVerifier } from "./google-verifier.js";
import { ACCOUNT_EMAIL, type AccountEmailPort } from "./account-email.port.js";
import { AccountEmailService } from "./account-email.service.js";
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
function credential(
  sub: string,
  email: string,
  hd: string | null = "example.test",
): Promise<string> {
  return new SignJWT({ sub, email, email_verified: true, ...(hd === null ? {} : { hd }) })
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
  let sourceIp = `fd00::${prefix.slice(0, 4)}:${prefix.slice(4, 8)}`;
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
  const send = vi.fn<AccountEmailPort["send"]>().mockResolvedValue(undefined);
  const verify = vi.spyOn(GoogleVerifier.prototype, "verify");
  // No background mail worker: this suite drains the reset queue itself and waits for its own recipient.
  vi.spyOn(AccountEmailService.prototype, "onModuleInit").mockImplementation(() => undefined);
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
  async function boot(): Promise<void> {
    await app?.close();
    vi.stubGlobal("fetch", fetchKeys);
    vi.stubEnv("WEB_APP_ORIGIN", origin);
    const module = await Test.createTestingModule({ imports: [IdentityModule, WorkspaceModule] })
      .overrideProvider("DATABASE")
      .useValue(racingDb)
      .overrideProvider(ACCOUNT_EMAIL)
      .useValue({ send })
      .compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.setGlobalPrefix("api/v1");
    app.set("trust proxy", "loopback");
    app.use(csrfMiddleware);
    await app.init();
  }
  beforeEach(async () => {
    verify.mockClear();
    fetchKeys.mockClear();
    send.mockClear();
    sourceIp = "fd00::" + randomUUID().slice(0, 4) + ":" + randomUUID().slice(0, 4);
    vi.stubEnv("GOOGLE_OAUTH_WEB_CLIENT_ID", clientId);
    vi.stubEnv("AUTH_SIGNUP_ENABLED", "true");
    await boot();
  });
  afterAll(async () => {
    await app?.close();
    await db.workspace.deleteMany({
      where: { defaultForUsers: { some: { email: { startsWith: prefix } } } },
    });
    const users = await db.user.findMany({
      where: { email: { startsWith: prefix } },
      select: { id: true },
    });
    await db.authEvent.deleteMany({ where: { userId: { in: users.map((user) => user.id) } } });
    await db.user.deleteMany({ where: { email: { startsWith: prefix } } });
    await db.$disconnect();
    verify.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  it("disables verification and public configuration without any Google request", async () => {
    vi.stubEnv("GOOGLE_OAUTH_WEB_CLIENT_ID", "");
    await boot();
    await api().get("/api/v1/auth/google/config").expect(200, { clientId: null });
    await api()
      .post("/api/v1/auth/google")
      .send({})
      .expect(503)
      .expect(({ body }) => expect(body.code).toBe("GOOGLE_SIGNIN_DISABLED"));
    expect(verify).not.toHaveBeenCalled();
    expect(fetchKeys).not.toHaveBeenCalled();
  });
  it("completes a login through the real config and CSRF bootstrap with a browser-style cookie jar", async () => {
    const config = await api().get("/api/v1/auth/google/config").expect(200);
    expect(config.body).toEqual({ clientId });
    const bootstrap = await api().get("/api/v1/auth/csrf").expect(200);
    const jar = new Map<string, string>();
    for (const cookie of sessionCookies(bootstrap)) {
      const [pair] = cookie.split(";");
      const [name, ...value] = pair!.split("=");
      jar.set(name!, value.join("="));
    }
    expect([...jar.keys()].sort()).toEqual(["g_csrf_token", "reelforge_csrf"]);
    expect(jar.get("reelforge_csrf")).toBe(bootstrap.body.token);
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const login = await api()
      .post("/api/v1/auth/google")
      .set("Origin", origin)
      .set("Cookie", cookie)
      .set("X-Forwarded-For", sourceIp)
      .set("X-CSRF-Token", bootstrap.body.token)
      .send({
        credential: await credential(prefix + "jar", address("jar")),
        g_csrf_token: jar.get("g_csrf_token"),
      })
      .expect(201);
    expect(sessionCookies(login).some((value) => value.startsWith("reelforge_session="))).toBe(
      true,
    );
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
    expect(verify).not.toHaveBeenCalled();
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
      expect(verify).not.toHaveBeenCalled();
      expect(fetchKeys).not.toHaveBeenCalled();
    } finally {
      await db.$executeRaw`DELETE FROM "AccountEmailLimit" WHERE "key" = ${key}`;
    }
  });
  it("links a verified normalized email, preserves password access and session cookie policy", async () => {
    const email = address("link");
    const account = await post("auth/register").send({ email, password }).expect(201);
    const assertion = await credential(prefix + "link", email);
    const originalSession = sessionCookies(account)[0]!.split(";")[0]!;
    await google(assertion)
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("LOCAL_EMAIL_UNVERIFIED"));
    const original = await db.user.findUniqueOrThrow({
      where: { email },
      include: { googleIdentity: true },
    });
    expect(original.emailVerifiedAt).toBeNull();
    expect(original.googleIdentity).toBeNull();
    // A pending email-change challenge (a separate row from the reset code) must not survive recovery.
    const pendingMailbox = address("pending-mailbox");
    await post("auth/me/email-change", originalSession + "; reelforge_csrf=app")
      .send({ email: pendingMailbox, password })
      .expect(202);
    const pendingCode = send.mock.calls.find(([item]) => item.to === pendingMailbox)![0].code;
    expect(await db.emailChallenge.count({ where: { userId: original.id } })).toBe(1);
    await post("auth/password-reset").send({ email }).expect(202);
    await vi.waitFor(async () => {
      await app.get(AccountEmailService).processResetDelivery();
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ to: email, purpose: "RESET_PASSWORD" }),
      );
    });
    const code = send.mock.calls.find(
      ([item]) => item.to === email && item.purpose === "RESET_PASSWORD",
    )![0].code;
    const recovered = "recovered-password-123";
    await post("auth/password-reset/confirm").send({ code, password: recovered }).expect(204);
    await api().get("/api/v1/auth/me").set("Cookie", originalSession).expect(401);
    await post("auth/login").send({ email, password }).expect(401);
    expect(await db.emailChallenge.count({ where: { userId: original.id } })).toBe(0);
    await post("auth/email-change/confirm").send({ code: pendingCode }).expect(400);
    expect((await db.user.findUniqueOrThrow({ where: { id: original.id } })).email).toBe(email);
    vi.stubEnv("AUTH_SIGNUP_ENABLED", "false");
    await boot();
    const passwordLogin = await post("auth/login").send({ email, password: recovered }).expect(201);
    const passwordSession = sessionCookies(passwordLogin)[0]!.split(";")[0]!;
    await post("auth/me/email-change", passwordSession + "; reelforge_csrf=app")
      .send({ email: address("new-mailbox"), password: recovered })
      .expect(202);
    const where = { userId: original.id };
    const challenge = await db.emailChallenge.findFirstOrThrow({ where });
    const passwordCredential = await db.passwordCredential.findUniqueOrThrow({ where });
    const googleLogin = await google(await credential(prefix + "link", email.toUpperCase())).expect(
      201,
    );
    await api()
      .get("/api/v1/auth/me/sign-in-methods")
      .set("Cookie", passwordSession)
      .expect(200)
      .expect(({ body }) => expect(body).toEqual({ password: true, google: true }));
    expect(await db.emailChallenge.findFirstOrThrow({ where })).toEqual(challenge);
    expect(await db.passwordCredential.findUniqueOrThrow({ where })).toEqual(passwordCredential);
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
    await post("auth/login").send({ email, password: recovered }).expect(401);
    await api().get("/api/v1/auth/me").set("Cookie", session).expect(401);
    await post("auth/logout", session + "; reelforge_csrf=other").expect(403);
    const logout = await post("auth/logout", session + "; reelforge_csrf=app").expect(201);
    expect(sessionCookies(logout)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^reelforge_session=;/),
        expect.stringMatching(/^reelforge_csrf=;/),
      ]),
    );
    // The browser applies the clearing cookies, so its retry carries no cookies at all.
    await api().post("/api/v1/auth/logout").set("Origin", origin).expect(201);
    await post("auth/logout", session + "; reelforge_csrf=app").expect(201);
    await db.user.update({ where: { email }, data: { suspendedAt: null } });
    await api().get("/api/v1/auth/me").set("Cookie", session).expect(401);
  });
  it.each([null, "", "other.example", "example.test.attacker.invalid"])(
    "refuses new and locally verified third-party addresses for hd=%s",
    async (hd) => {
      const email = address(randomUUID());
      const token = await credential(randomUUID(), email, hd);
      await google(token)
        .expect(403)
        .expect(({ body }) => expect(body.code).toBe("GOOGLE_EMAIL_NOT_AUTHORITATIVE"));
      expect(await db.user.count({ where: { email } })).toBe(0);
      await db.user.create({ data: { email, emailVerifiedAt: new Date() } });
      await google(token)
        .expect(403)
        .expect(({ body }) => expect(body.code).toBe("GOOGLE_EMAIL_NOT_AUTHORITATIVE"));
    },
  );
  it.each(["gmail.com", "googlemail.com"])(
    "accepts %s without hosted-domain metadata",
    async (domain) => {
      const email = prefix + "@" + domain;
      await google(await credential(randomUUID(), email, null)).expect(201);
      expect(
        (await db.user.findUniqueOrThrow({ where: { email } })).emailVerifiedAt,
      ).toBeInstanceOf(Date);
    },
  );
  it("reads sign-in configuration at startup and keeps password CSRF independent of later env changes", async () => {
    vi.stubEnv("AUTH_SIGNUP_ENABLED", "invalid");
    await api().get("/api/v1/auth/csrf").expect(200);
    await expect(boot()).rejects.toThrow("AUTH_SIGNUP_ENABLED");
    vi.stubEnv("AUTH_SIGNUP_ENABLED", "true");
    vi.stubEnv("GOOGLE_OAUTH_WEB_CLIENT_ID", "not-a-web-client-id");
    await expect(boot()).rejects.toThrow("GOOGLE_OAUTH_WEB_CLIENT_ID");
  });
  it("rejects unknown emails when signup is closed", async () => {
    vi.stubEnv("AUTH_SIGNUP_ENABLED", "false");
    await boot();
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
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
    // Same as password registration on main: no workspace is provisioned. The user lands in the
    // existing onboarding, which creates their first workspace.
    expect(user.defaultWorkspaceId).toBeNull();
    expect(await db.workspaceMembership.count({ where: { userId } })).toBe(0);
    await api().get("/api/v1/workspaces").set("Cookie", cookies).expect(200, []);
    await api()
      .get("/api/v1/auth/me")
      .set("Cookie", cookies)
      .expect(200)
      .expect(({ body }) =>
        expect(Object.keys(body).sort()).toEqual(["displayName", "email", "userId"]),
      );
    await api()
      .get("/api/v1/auth/me/sign-in-methods")
      .set("Cookie", cookies)
      .expect(200, { password: false, google: true });
    await api().get("/api/v1/auth/me/sign-in-methods").expect(401);
    const otherEmail = address("unrelated");
    const other = await post("auth/register").send({ email: otherEmail, password }).expect(201);
    expect(other.body.userId).not.toBe(userId);
    const changed = await google(await credential(sub, otherEmail, null)).expect(201);
    expect(changed.body.userId).toBe(userId);
    expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).email).toBe(email);
  });
});
