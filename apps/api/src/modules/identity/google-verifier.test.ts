import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleVerifier } from "./google-verifier.js";

const first = await generateKeyPair("RS256");
const second = await generateKeyPair("RS256");
const firstKey = { ...(await exportJWK(first.publicKey)), kid: "first" };
const secondKey = { ...(await exportJWK(second.publicKey)), kid: "second" };
const clientId = "studio.apps.googleusercontent.com";
const now = Math.floor(Date.now() / 1000);

function sign(
  overrides: Record<string, unknown> = {},
  kid = "first",
  key = first.privateKey,
): Promise<string> {
  return new SignJWT({
    aud: clientId,
    iss: "accounts.google.com",
    exp: now + 3600,
    iat: now,
    sub: "stable",
    email: "Person@Example.org",
    email_verified: true,
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256", kid })
    .sign(key);
}
const reply = (key = firstKey): Response =>
  Response.json(
    { keys: [key] },
    {
      headers: { "Cache-Control": "public, max-age=20", Age: "5" },
    },
  );
const fetchKeys = vi.fn<typeof fetch>();
let verifier: GoogleVerifier;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now * 1000);
  fetchKeys.mockReset().mockImplementation(async () => reply());
  vi.stubGlobal("fetch", fetchKeys);
  verifier = new GoogleVerifier();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Google ID tokens", () => {
  it.each([
    ["audience", { aud: "other-client" }],
    ["array audience", { aud: [clientId, "other-client"] }],
    ["issuer", { iss: "https://invalid.example" }],
    ["expired", { iat: now - 3500, exp: now - 40 }],
    ["future issuance", { iat: now + 90 }],
    ["not yet valid", { nbf: now + 90 }],
    ["missing iat", { iat: undefined }],
    ["missing exp", { exp: undefined }],
    ["missing subject", { sub: undefined }],
    ["empty subject", { sub: "" }],
    ["missing email", { email: undefined }],
    ["unverified email", { email_verified: false }],
    ["string verification flag", { email_verified: "true" }],
  ] as const)("rejects %s", async (_label, overrides) => {
    await expect(verifier.verify(await sign(overrides), clientId)).rejects.toMatchObject({
      response: { code: "GOOGLE_CREDENTIAL_INVALID" },
    });
  });
  it("rejects an unknown kid, a mismatched signature and a different algorithm", async () => {
    for (const token of [
      await sign({}, "unknown"),
      await sign({}, "first", second.privateKey),
      await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).sign(new Uint8Array(32)),
    ])
      await expect(verifier.verify(token, clientId)).rejects.toMatchObject({ status: 401 });
    expect(fetchKeys).toHaveBeenCalledTimes(1);
  });
  it("shares concurrent key fetches, honors remaining max-age, and refreshes after rotation", async () => {
    const token = await sign({ iss: "https://accounts.google.com" });
    await Promise.all([verifier.verify(token, clientId), verifier.verify(token, clientId)]);
    expect(fetchKeys).toHaveBeenCalledTimes(1);
    expect(fetchKeys.mock.calls[0]?.[0].toString()).toBe(
      "https://www.googleapis.com/oauth2/v3/certs",
    );
    expect(fetchKeys.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    vi.setSystemTime((now + 10) * 1000);
    await expect(verifier.verify(token, clientId)).resolves.toEqual({
      sub: "stable",
      email: "person@example.org",
    });
    expect(fetchKeys).toHaveBeenCalledTimes(1);
    vi.setSystemTime((now + 16) * 1000);
    await verifier.verify(token, clientId);
    expect(fetchKeys).toHaveBeenCalledTimes(2);
    fetchKeys.mockImplementation(async () => reply(secondKey));
    vi.setSystemTime((now + 22) * 1000);
    await verifier.verify(await sign({}, "second", second.privateKey), clientId);
    expect(fetchKeys).toHaveBeenCalledTimes(3);
  });
});
