import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { expect, it } from "vitest";

it("forwards the operator origin and trusted peers to the Compose API", () => {
  const compose = parse(
    readFileSync(new URL("../../../../../compose.yaml", import.meta.url), "utf8"),
    { merge: true },
  );
  expect(compose.services.api.environment).toMatchObject({
    WEB_APP_ORIGIN: "${WEB_APP_ORIGIN:-http://localhost:${REELFURNACE_WEB_PORT:-3000}}",
    API_TRUSTED_PROXIES: "${API_TRUSTED_PROXIES:-}",
  });
});

it("documents the browser and CDN requirements for GIS credentials", () => {
  const guide = readFileSync(
    new URL("../../../../../docs/GOOGLE_SIGN_IN.md", import.meta.url),
    "utf8",
  );
  for (const [directive, path] of [
    ["script-src", "client"],
    ["frame-src", ""],
    ["connect-src", ""],
    ["style-src", "style"],
  ])
    expect(guide).toContain(`| \`${directive}\` | \`https://accounts.google.com/gsi/${path}\` |`);
  for (const setting of [
    "reelforge_session",
    "reelforge_csrf",
    "g_csrf_token",
    "Origin",
    "X-CSRF-Token",
    "same-origin-allow-popups",
    "node404",
  ])
    expect(guide).toContain(setting);
});

it("links the Google sign-in decision from the operator guide and M01 handoff", () => {
  const root = new URL("../../../../../", import.meta.url);
  const status = readFileSync(
    new URL("work-packages/M01-identity-and-workspace/STATUS.md", root),
    "utf8",
  );
  const inventory = status
    .split("Changed files across the feature branch and review fixes:")[1]
    ?.split("The operator")[0];
  for (const name of ["admin.http.integration.test.ts", "release-gate.http.integration.test.ts"])
    expect(inventory).toContain(name);
  const decisions = readFileSync(new URL("docs/DECISION_LOG.md", root), "utf8");
  expect(decisions).toMatch(/^## ADR-030 .*Google sign-in/m);
  for (const path of [
    "docs/GOOGLE_SIGN_IN.md",
    "work-packages/M01-identity-and-workspace/STATUS.md",
  ])
    expect(readFileSync(new URL(path, root), "utf8")).toContain("DECISION_LOG.md#adr-030");
});
