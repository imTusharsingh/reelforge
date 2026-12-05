import { randomBytes, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { ForbiddenException } from "@nestjs/common";

export const CSRF_COOKIE = "reelforge_csrf";
const SESSION_COOKIE = "reelforge_session";
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function createCsrfToken(): string {
  return randomBytes(32).toString("base64url");
}

function cookieValue(request: Pick<Request, "headers">, name: string): string | undefined {
  return request.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1)
    .replace(/^"|"$/g, "");
}

function invalid(code: "CSRF_TOKEN_INVALID" | "CSRF_ORIGIN_INVALID"): never {
  throw new ForbiddenException({ code, message: code });
}

export function originAllowed(
  request: Pick<Request, "headers">,
  configured: string | undefined,
): boolean {
  if (!configured) return false;
  let expected: URL;
  try {
    expected = new URL(configured);
  } catch {
    return false;
  }
  const candidate = request.headers.origin ?? request.headers.referer;
  if (!candidate) return false;
  try {
    return new URL(candidate).origin === expected.origin;
  } catch {
    return false;
  }
}

export function validateDoubleSubmit(
  request: Pick<Request, "headers">,
  name: string,
  header: unknown,
): void {
  const cookie = cookieValue(request, name);
  if (
    !cookie ||
    typeof header !== "string" ||
    Buffer.byteLength(cookie) !== Buffer.byteLength(header)
  )
    invalid("CSRF_TOKEN_INVALID");
  if (!timingSafeEqual(Buffer.from(cookie), Buffer.from(header))) invalid("CSRF_TOKEN_INVALID");
}

export function validateCsrf(request: Pick<Request, "headers">): void {
  validateDoubleSubmit(request, CSRF_COOKIE, request.headers["x-csrf-token"]);
  if (!originAllowed(request, process.env.WEB_APP_ORIGIN)) invalid("CSRF_ORIGIN_INVALID");
}

export function csrfMiddleware(request: Request, _response: Response, next: NextFunction): void {
  if (!UNSAFE_METHODS.has(request.method)) return next();
  const path = request.path
    .toLowerCase()
    .replace(/^\/api\/v1(?=\/|$)/, "")
    .replace(/\/$/, "");
  const session = cookieValue(request, SESSION_COOKIE);
  const preAuth = [
    "/auth/login",
    "/auth/logout",
    "/auth/register",
    "/auth/password-reset",
    "/auth/password-reset/confirm",
    "/auth/email-change/confirm",
  ].includes(path);
  // The Google handler checks configuration before applying validateCsrf.
  if (path === "/auth/google") return next();
  if (
    path === "/auth/logout" &&
    session === undefined &&
    request.headers.authorization?.startsWith("Bearer ")
  )
    return next();
  if (session === undefined && !preAuth) return next();
  try {
    validateCsrf(request);
  } catch (error) {
    return next(error);
  }
  return next();
}
