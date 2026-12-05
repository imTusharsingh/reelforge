const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function csrfFailureMessage(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const code = (payload as { code?: unknown }).code;
  return code === "CSRF_TOKEN_INVALID" || code === "CSRF_ORIGIN_INVALID"
    ? "Your secure session expired. Retry the request or sign in again."
    : undefined;
}

export function csrfTokenFromCookie(name = "reelforge_csrf"): string | undefined {
  if (typeof document === "undefined") return undefined;
  return document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

export function withCsrf(init: RequestInit = {}): RequestInit {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  const token = csrfTokenFromCookie();
  if (UNSAFE.has(method) && token) headers.set("X-CSRF-Token", token);
  return { ...init, headers };
}

export async function ensureCsrfToken(): Promise<void> {
  const response = await fetch("/api/v1/auth/csrf", { credentials: "include" });
  if (!response.ok) throw new Error("Unable to initialize secure sign-in.");
}
