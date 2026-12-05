import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { z } from "zod";

const config = z.object({
  GOOGLE_OAUTH_WEB_CLIENT_ID: z.string().trim().max(256).optional(),
  AUTH_SIGNUP_ENABLED: z.enum(["true", "false"]).default("true"),
});

export function googleClientId(): string | null {
  return config.parse(process.env).GOOGLE_OAUTH_WEB_CLIENT_ID || null;
}

export function requireGoogleClientId(): string {
  const id = googleClientId();
  if (!id)
    throw new ServiceUnavailableException({
      code: "GOOGLE_SIGNIN_DISABLED",
      message: "Google sign-in is not configured.",
    });
  return id;
}

export function requireOpenSignup(): void {
  if (config.parse(process.env).AUTH_SIGNUP_ENABLED === "false")
    throw new ForbiddenException({
      code: "SIGNUP_CLOSED",
      message: "New account registration is closed.",
    });
}
