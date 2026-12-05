import { Injectable, UnauthorizedException } from "@nestjs/common";
import { createLocalJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";

const certificates = new URL("https://www.googleapis.com/oauth2/v3/certs");
const claims = z.object({
  sub: z.string().min(1).max(255).regex(/^\S+$/),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  email_verified: z.literal(true),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
});

function cacheLifetime(headers: Headers): number {
  const control = headers.get("cache-control") ?? "";
  if (/\b(?:no-cache|no-store)\b/i.test(control)) return 0;
  const seconds = Number(control.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1] ?? 300);
  return Math.max(0, seconds - Number(headers.get("age") ?? 0)) * 1000;
}

@Injectable()
export class GoogleVerifier {
  private cache?: { keys: ReturnType<typeof createLocalJWKSet>; expiresAt: number };
  private refreshAfter = 0;
  private pending: Promise<void> | undefined;

  private async reload(): Promise<void> {
    if (this.pending) return this.pending;
    this.refreshAfter = Date.now() + 5000;
    this.pending = this.fetchKeys().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async fetchKeys(): Promise<void> {
    const response = await fetch(certificates, {
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
    if (!response.ok) throw new Error();
    const keys = createLocalJWKSet(await response.json());
    this.cache = { keys, expiresAt: Date.now() + cacheLifetime(response.headers) };
  }

  private readonly key: JWTVerifyGetKey = async (header, jws) => {
    if (typeof header.kid !== "string" || !header.kid) throw new Error();
    if (!this.cache || this.cache.expiresAt <= Date.now()) await this.reload();
    try {
      return await this.cache!.keys(header, jws);
    } catch (error) {
      if (!(error instanceof errors.JWKSNoMatchingKey) || Date.now() < this.refreshAfter)
        throw error;
      await this.reload();
      return this.cache!.keys(header, jws);
    }
  };

  public async verify(token: string, clientId: string): Promise<{ sub: string; email: string }> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ["RS256"],
        audience: clientId,
        issuer: ["accounts.google.com", "https://accounts.google.com"],
        requiredClaims: ["exp", "iat", "sub"],
        clockTolerance: 30,
        maxTokenAge: "1h",
      });
      const verified = claims.parse(payload);
      if (payload.aud !== clientId || verified.exp <= verified.iat) throw new Error();
      return { sub: verified.sub, email: verified.email };
    } catch {
      throw new UnauthorizedException({
        code: "GOOGLE_CREDENTIAL_INVALID",
        message: "Google sign-in could not be verified. Please try again.",
      });
    }
  }
}
