import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpException,
  Patch,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { ChangePasswordRequestSchema, UpdateAuthMeRequestSchema } from "@reelforge/contracts";
import { AuthGuard, requestToken, type AuthenticatedRequest } from "./auth.guard.js";
import { IdentityService } from "./identity.service.js";
import { z } from "zod";
import { GoogleVerifier } from "./google-verifier.js";

import {
  createCsrfToken,
  CSRF_COOKIE,
  validateCsrf,
  validateDoubleSubmit,
} from "./csrf.middleware.js";

type Credentials = { email: string; password: string; displayName?: string };
function parseCredentials(body: unknown): Credentials {
  if (typeof body !== "object" || body === null) throw new BadRequestException("Invalid request");
  const candidate = body as Record<string, unknown>;
  if (typeof candidate.email !== "string" || typeof candidate.password !== "string")
    throw new BadRequestException("Invalid request");
  return {
    email: candidate.email,
    password: candidate.password,
    ...(typeof candidate.displayName === "string" ? { displayName: candidate.displayName } : {}),
  };
}

function parseStrict<T>(schema: { parse: (value: unknown) => T }, body: unknown): T {
  try {
    return schema.parse(body);
  } catch {
    throw new BadRequestException("Invalid request");
  }
}

function setCsrfCookie(response: Response, token = createCsrfToken(), name = CSRF_COOKIE): void {
  response.cookie(name, token, {
    httpOnly: false,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
  });
}

function establishSession(
  response: Response,
  result: { userId: string; token: string },
): { userId: string } {
  response.cookie("reelforge_session", result.token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
  });
  setCsrfCookie(response);
  return { userId: result.userId };
}

const googleRequest = z.strictObject({
  credential: z.string().min(1).max(16384),
  g_csrf_token: z.unknown().optional(),
});

@Controller("auth")
export class IdentityController {
  public constructor(
    private readonly identity: IdentityService,
    private readonly verifier: GoogleVerifier,
  ) {}

  @Get("google/config")
  @Header("Cache-Control", "no-store")
  public googleConfig(): { clientId: string | null } {
    return { clientId: this.identity.policy.clientId };
  }

  @Get("csrf")
  @Header("Cache-Control", "no-store")
  public csrf(@Res({ passthrough: true }) response: Response): { token: string } {
    const token = createCsrfToken();
    setCsrfCookie(response, token);
    // GIS's JavaScript callback supplies only the credential. Seed the cookie
    // for the callback's same-origin double submit alongside the app token.
    if (this.identity.policy.clientId) setCsrfCookie(response, createCsrfToken(), "g_csrf_token");
    return { token };
  }

  @Post("register")
  public async register(
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ userId: string }> {
    const input = parseCredentials(body);
    const result = await this.identity.register(input.email, input.password, input.displayName);
    return establishSession(response, result);
  }

  @Post("login")
  public async login(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ userId: string }> {
    const input = parseCredentials(body);
    await this.identity.admitLogin(request.ip ?? "unknown");
    const result = await this.identity.login(input.email, input.password);
    return establishSession(response, result);
  }

  @Post("google")
  public async google(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ userId: string }> {
    const clientId = this.identity.policy.requireGoogleClientId();
    validateCsrf(request);
    const input = parseStrict(googleRequest, body);
    validateDoubleSubmit(request, "g_csrf_token", input.g_csrf_token);
    await this.identity.admitLogin(request.ip ?? "unknown");
    try {
      const account = await this.verifier.verify(input.credential, clientId);
      return establishSession(response, await this.identity.googleLogin(account));
    } catch (error) {
      if (error instanceof HttpException) await this.identity.recordLoginFailure();
      throw error;
    }
  }

  @Post("logout")
  public async logout(
    @Req() request: Request & Partial<Pick<AuthenticatedRequest, "principal">>,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ ok: true }> {
    const principal = await this.identity.revokeToken(requestToken(request));
    if (principal) request.principal = principal;
    response.clearCookie("reelforge_session", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
    });
    response.clearCookie("g_csrf_token", {
      path: "/",
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
    });
    response.clearCookie(CSRF_COOKIE, {
      httpOnly: false,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
    });
    return { ok: true };
  }

  @Get("me")
  @UseGuards(AuthGuard)
  public async me(@Req() request: AuthenticatedRequest): ReturnType<IdentityService["me"]> {
    return this.identity.me(request.principal.userId);
  }

  @Get("me/sign-in-methods")
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  public async signInMethods(
    @Req() request: AuthenticatedRequest,
  ): ReturnType<IdentityService["signInMethods"]> {
    return this.identity.signInMethods(request.principal.userId);
  }

  @Patch("me")
  @UseGuards(AuthGuard)
  public async updateMe(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): ReturnType<IdentityService["me"]> {
    const input = parseStrict(UpdateAuthMeRequestSchema, body);
    return this.identity.updateProfile(request.principal.userId, input.displayName);
  }

  @Post("me/password")
  @UseGuards(AuthGuard)
  public async changePassword(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ ok: true; revokedSessions: number }> {
    const input = parseStrict(ChangePasswordRequestSchema, body);
    return this.identity.changePassword(
      request.principal,
      input.currentPassword,
      input.newPassword,
    );
  }
}
