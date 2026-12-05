import { ConflictException, UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@reelforge/database";
import { lockIdentityUser } from "./identity-lock.js";
import { requireOpenSignup } from "./signin-policy.js";

type GoogleAccount = { sub: string; email: string };

export async function resolveGoogleAccount(
  tx: Prisma.TransactionClient,
  { sub, email }: GoogleAccount,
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
    if (!current.emailVerifiedAt)
      await tx.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
  } else {
    requireOpenSignup();
    const created = await tx.user.create({ data: { email, emailVerifiedAt: new Date() } });
    userId = created.id;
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
