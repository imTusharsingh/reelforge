import { z } from "zod";

/**
 * C5/M22 account contracts. Identity bodies are strict: unknown keys (including `email` on profile
 * edits) are rejected.
 */

export const AuthMeResponseSchema = z
  .object({
    userId: z.uuid(),
    email: z.email(),
    displayName: z.string().nullable(),
  })
  .strict();
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

/** Separate from `AuthMeResponse` so the published v1 profile contract stays unchanged. */
export const AuthSignInMethodsResponseSchema = z
  .object({ password: z.boolean(), google: z.boolean() })
  .strict();
export type AuthSignInMethodsResponse = z.infer<typeof AuthSignInMethodsResponseSchema>;

export const UpdateAuthMeRequestSchema = z
  .object({
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((value) => !/[\p{Cc}]/u.test(value), "Display name contains invalid characters"),
  })
  .strict();
export type UpdateAuthMeRequest = z.infer<typeof UpdateAuthMeRequestSchema>;

export const ChangePasswordRequestSchema = z
  .object({
    currentPassword: z.string().max(1024),
    newPassword: z.string().max(1024),
  })
  .strict();
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;

export const ChangePasswordResponseSchema = z
  .object({
    ok: z.literal(true),
    revokedSessions: z.number().int().nonnegative(),
  })
  .strict();
export type ChangePasswordResponse = z.infer<typeof ChangePasswordResponseSchema>;
