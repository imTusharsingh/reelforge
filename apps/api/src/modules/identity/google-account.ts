import { ConflictException, ForbiddenException, UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@reelforge/database";
import { lockIdentityUser } from "./identity-lock.js";
import { createOwnedWorkspace } from "../workspace/workspace.service.js";
import type { SignInPolicy } from "./signin-policy.js";

type GoogleAccount = { sub: string; email: string; hd?: string };

function requireAuthoritativeEmail(email: string, hd?: string): void {
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (domain !== "gmail.com" && domain !== "googlemail.com" && domain !== hd)
    throw new ForbiddenException({
      code: "GOOGLE_EMAIL_NOT_AUTHORITATIVE",
      message: "Use a Gmail or Google Workspace address, or sign in with your email and password.",
    });
}

export async function resolveGoogleAccount(
  tx: Prisma.TransactionClient,
  { sub, email, hd }: GoogleAccount,
  policy: SignInPolicy,
): Promise<string> {
  const identity = await tx.googleIdentity.findUnique({ where: { sub } });
  let userId =
    identity?.userId ?? (await tx.user.findUnique({ where: { email }, select: { id: true } }))?.id;
  if (userId) {
    await lockIdentityUser(tx, userId);
    const current = await tx.user.findUnique({
      where: { id: userId },
      include: { googleIdentity: true },
    });
    if (!current || current.suspendedAt) throw new UnauthorizedException("Sign-in unavailable.");
    // A linked subject is stable across email changes. Never transfer a link or
    // overwrite the local email based on the new address in the assertion.
    if (current.googleIdentity?.sub === sub) return userId;
    if (identity || current.googleIdentity || current.email !== email)
      throw new ConflictException({
        code: "GOOGLE_LINK_CONFLICT",
        message: "Use your existing sign-in method.",
      });
    requireAuthoritativeEmail(email, hd);
    if (!current.emailVerifiedAt)
      throw new ForbiddenException({
        code: "LOCAL_EMAIL_UNVERIFIED",
        message: "Verify your email or reset your password first, then sign in with Google again.",
      });
  } else {
    policy.requireOpenSignup();
    requireAuthoritativeEmail(email, hd);
    const created = await tx.user.create({ data: { email, emailVerifiedAt: new Date() } });
    userId = created.id;
    await createOwnedWorkspace(tx, userId, "My workspace");
    await tx.authEvent.create({
      data: { userId, eventType: "auth.registered", outcome: "success" },
    });
  }
  await tx.googleIdentity.create({ data: { sub, userId } });
  await tx.authEvent.create({
    data: { userId, eventType: "auth.google_linked", outcome: "success" },
  });
  return userId;
}
