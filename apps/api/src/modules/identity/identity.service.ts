import { claimEmailQuota } from "./account-email-admission.js";
import { resolveGoogleAccount } from "./google-account.js";
import type { AuthMeResponse, AuthSignInMethodsResponse } from "@reelforge/contracts";
import { SignInPolicy } from "./signin-policy.js";
import { lockIdentityUser } from "./identity-lock.js";
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { Prisma } from "@reelforge/database";
import type { Database, Principal } from "./identity.types.js";
import {
  createSessionToken,
  DUMMY_PASSWORD_HASH,
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from "./auth.crypto.js";

function normalizeDisplayName(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 80) {
    throw new BadRequestException("Display name must be between 1 and 80 characters.");
  }
  if (/[\p{Cc}]/u.test(trimmed)) {
    throw new BadRequestException("Display name contains invalid characters.");
  }
  return trimmed;
}

function emailConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002")
    return false;
  const adapter = error.meta?.driverAdapterError as
    | { cause?: { constraint?: { index?: unknown } } }
    | undefined;
  return adapter?.cause?.constraint?.index === "users_email_key";
}

const profileFields = { id: true, email: true, displayName: true } as const;
function profile(user: Prisma.UserGetPayload<{ select: typeof profileFields }>): AuthMeResponse {
  return {
    userId: user.id,
    email: user.email,
    displayName: user.displayName,
  };
}

type IssuedSession = { userId: string; token: string };

async function issueSession(
  tx: Prisma.TransactionClient,
  userId: string,
  eventType: string,
): Promise<IssuedSession> {
  const token = createSessionToken();
  await tx.session.create({
    data: {
      userId,
      tokenHash: hashSessionToken(token),
      expiresAt: new Date(Date.now() + 30 * 86400_000),
    },
  });
  await tx.authEvent.create({ data: { userId, eventType, outcome: "success" } });
  return { userId, token };
}

@Injectable()
export class IdentityService {
  public constructor(
    @Inject("DATABASE") private readonly db: Database,
    @Inject(SignInPolicy) public readonly policy = new SignInPolicy(),
  ) {}

  public async register(
    email: string,
    password: string,
    displayName?: string,
  ): Promise<{ userId: string; token: string }> {
    this.policy.requireOpenSignup();
    const normalizedEmail = email.trim().toLowerCase();
    const passwordHash = await hashPassword(password);
    const data = {
      email: normalizedEmail,
      credential: { create: { passwordHash } },
      ...(displayName === undefined ? {} : { displayName }),
    };
    return this.db
      .$transaction(async (tx) => {
        const created = await tx.user.create({ data, select: { id: true } });
        return issueSession(tx, created.id, "auth.registered");
      })
      .catch((error: unknown) => {
        if (!emailConflict(error)) throw error;
        throw new ConflictException({
          code: "REGISTRATION_UNAVAILABLE",
          message: "Try signing in, resetting your password, or using a different email address.",
        });
      });
  }

  public async login(email: string, password: string): Promise<{ userId: string; token: string }> {
    const user = await this.db.user.findUnique({
      where: { email: email.trim().toLowerCase() },
      include: { credential: true },
    });
    const valid = await verifyPassword(
      password,
      user?.credential?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user || user.suspendedAt || !valid) {
      await this.db.authEvent.create({
        data: { ...(user ? { userId: user.id } : {}), eventType: "auth.login", outcome: "failure" },
      });
      throw new UnauthorizedException("Invalid credentials");
    }
    return this.db.$transaction(async (tx) => {
      await lockIdentityUser(tx, user.id);
      const current = await tx.user.findUnique({
        where: { id: user.id },
        include: { credential: true },
      });
      if (
        !user.credential ||
        current?.email !== user.email ||
        current.suspendedAt ||
        current.credential?.passwordHash !== user.credential.passwordHash
      )
        throw new UnauthorizedException("Invalid credentials");
      return issueSession(tx, user.id, "auth.login");
    });
  }

  public async admitLogin(source: string): Promise<void> {
    if (!(await claimEmailQuota(this.db, "login:source", source, 30, 60)))
      throw new HttpException(
        { code: "TOO_MANY_ATTEMPTS", message: "Too many attempts. Try again in a minute." },
        429,
      );
  }

  public async googleLogin(account: {
    sub: string;
    email: string;
    hd?: string;
  }): Promise<IssuedSession> {
    const resolve = (): Promise<IssuedSession> =>
      this.db.$transaction(async (tx) => {
        const userId = await resolveGoogleAccount(tx, account, this.policy);
        return issueSession(tx, userId, "auth.login");
      });
    try {
      return await resolve();
    } catch (error) {
      // Concurrent first sign-ins can both see no user/link. The loser's
      // transaction rolled back; re-read the winning identity in a fresh one.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002")
        throw error;
      return resolve();
    }
  }

  public async recordLoginFailure(): Promise<void> {
    await this.db.authEvent.create({ data: { eventType: "auth.login", outcome: "failure" } });
  }

  public async principalForToken(token: string): Promise<Principal> {
    const session = await this.db.session.findUnique({
      where: { tokenHash: hashSessionToken(token) },
      include: { user: { select: { suspendedAt: true } } },
    });
    if (
      !session ||
      session.user.suspendedAt ||
      session.revokedAt ||
      session.expiresAt <= new Date()
    )
      throw new UnauthorizedException("Unauthenticated");
    return { userId: session.userId, sessionId: session.id };
  }

  public async revokeToken(token: string | undefined): Promise<Principal | undefined> {
    if (!token) return;
    return this.db.$transaction(async (tx) => {
      const [session] = await tx.session.updateManyAndReturn({
        where: { tokenHash: hashSessionToken(token), revokedAt: null },
        data: { revokedAt: new Date() },
        select: { id: true, userId: true },
      });
      if (!session) return;
      await tx.authEvent.create({
        data: { userId: session.userId, eventType: "auth.logout", outcome: "success" },
      });
      return { userId: session.userId, sessionId: session.id };
    });
  }

  public async me(userId: string): Promise<AuthMeResponse> {
    const user = await this.db.user.findUnique({ where: { id: userId }, select: profileFields });
    if (!user) throw new UnauthorizedException("Unauthenticated");
    return profile(user);
  }

  public async signInMethods(userId: string): Promise<AuthSignInMethodsResponse> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: {
        credential: { select: { userId: true } },
        googleIdentity: { select: { userId: true } },
      },
    });
    if (!user) throw new UnauthorizedException("Unauthenticated");
    return { password: !!user.credential, google: !!user.googleIdentity };
  }

  public async updateProfile(userId: string, displayName: string): Promise<AuthMeResponse> {
    const normalized = normalizeDisplayName(displayName);
    const user = await this.db.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: userId },
        data: { displayName: normalized },
        select: profileFields,
      });
      await tx.authEvent.create({
        data: { userId, eventType: "auth.profile_updated", outcome: "success" },
      });
      return updated;
    });
    return profile(user);
  }

  public async changePassword(
    principal: Principal,
    currentPassword: string,
    newPassword: string,
  ): Promise<{ ok: true; revokedSessions: number }> {
    const now = new Date();
    const recentFailures = await this.db.authEvent.count({
      where: {
        userId: principal.userId,
        eventType: "auth.password_changed",
        outcome: "failure",
        occurredAt: { gte: new Date(now.getTime() - 15 * 60 * 1000) },
      },
    });
    if (recentFailures >= 5) {
      await this.db.authEvent.create({
        data: {
          userId: principal.userId,
          eventType: "auth.password_changed",
          outcome: "rate_limited",
        },
      });
      throw new HttpException(
        { message: "Too many attempts. Try again later.", code: "TOO_MANY_ATTEMPTS" },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.db.user.findUnique({
      where: { id: principal.userId },
      include: { credential: true },
    });
    if (!user) throw new UnauthorizedException("Unauthenticated");

    const valid = await verifyPassword(
      currentPassword,
      user.credential?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user.credential || !valid) {
      await this.db.authEvent.create({
        data: {
          userId: principal.userId,
          eventType: "auth.password_changed",
          outcome: "failure",
        },
      });
      throw new UnauthorizedException({
        message: "Invalid credentials",
        code: "INVALID_CREDENTIALS",
      });
    }

    if (newPassword === currentPassword) {
      throw new BadRequestException("New password must differ from the current password.");
    }
    const previousHash = user.credential.passwordHash;
    const passwordHash = await hashPassword(newPassword);

    const revokedSessions = await this.db.$transaction(async (tx) => {
      await lockIdentityUser(tx, principal.userId);
      const updated = await tx.passwordCredential.updateMany({
        where: { userId: principal.userId, passwordHash: previousHash },
        data: { passwordHash },
      });
      if (updated.count !== 1) throw new UnauthorizedException("Invalid credentials");
      await tx.emailChallenge.deleteMany({ where: { userId: principal.userId } });
      const revoked = await tx.session.updateMany({
        where: {
          userId: principal.userId,
          id: { not: principal.sessionId },
          revokedAt: null,
        },
        data: { revokedAt: now },
      });
      await tx.authEvent.create({
        data: {
          userId: principal.userId,
          eventType: "auth.password_changed",
          outcome: "success",
        },
      });
      return revoked.count;
    });

    return { ok: true, revokedSessions };
  }
}
