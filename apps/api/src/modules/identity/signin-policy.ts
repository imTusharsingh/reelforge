import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { z } from "zod";

const config = z.object({
  GOOGLE_OAUTH_WEB_CLIENT_ID: z
    .string()
    .trim()
    .max(256)
    .regex(/^(?:[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com)?$/)
    .optional(),
  AUTH_SIGNUP_ENABLED: z.enum(["true", "false"]).default("true"),
});

export class SignInPolicy {
  private readonly settings = config.parse(process.env);
  public readonly clientId = this.settings.GOOGLE_OAUTH_WEB_CLIENT_ID || null;

  public requireGoogleClientId(): string {
    if (!this.clientId)
      throw new ServiceUnavailableException({
        code: "GOOGLE_SIGNIN_DISABLED",
        message: "Google sign-in is not configured.",
      });
    return this.clientId;
  }

  public requireOpenSignup(): void {
    if (this.settings.AUTH_SIGNUP_ENABLED === "false")
      throw new ForbiddenException({
        code: "SIGNUP_CLOSED",
        message: "New account registration is closed.",
      });
  }
}
