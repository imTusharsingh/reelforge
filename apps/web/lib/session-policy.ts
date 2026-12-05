import { ApiError } from "./api";

export function isAlreadyInvalidSession(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

export function sessionFailureMessage(error: unknown): string {
  if (isAlreadyInvalidSession(error)) return "Your session has already expired.";
  return "We could not sign you out. Check your connection and try again.";
}

export function isCurrentGeneration(current: number, requestGeneration: number): boolean {
  return current === requestGeneration;
}

export async function resolveCurrentRequest<T>(
  request: Promise<T>,
  getCurrentGeneration: () => number,
  requestGeneration: number,
): Promise<T | null> {
  try {
    const result = await request;
    return isCurrentGeneration(getCurrentGeneration(), requestGeneration) ? result : null;
  } catch (error) {
    if (!isCurrentGeneration(getCurrentGeneration(), requestGeneration)) return null;
    throw error;
  }
}

export function studioDestination(search: string): string {
  const next = new URLSearchParams(search).get("next");
  // Accept local Studio paths only. Check the normalized pathname too:
  // removing dot segments can expose a second leading slash.
  if (!next?.startsWith("/") || next.startsWith("//") || /[\\\p{Cc}]/u.test(next)) return "/";
  const url = new URL(next, window.location.origin);
  if (
    url.origin !== window.location.origin ||
    url.pathname.startsWith("//") ||
    /%2f|%5c/i.test(url.pathname) ||
    ["/sign-in", "/create-account"].includes(url.pathname.replace(/\/+$/, ""))
  )
    return "/";
  return url.pathname + url.search + url.hash;
}
