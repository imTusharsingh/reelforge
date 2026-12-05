import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("releases the exclusive workspace schema lock before validating existing rows", () => {
  const sql = (name: string): string =>
    readFileSync(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");
  const add = sql("20261201020000_workspace_provider_models");
  expect(add).toMatch(/SET LOCAL lock_timeout/iu);
  expect(add).toMatch(/CHECK[\s\S]+NOT VALID;\s*COMMIT;/iu);
  expect(add).not.toMatch(/VALIDATE CONSTRAINT/iu);
  expect(sql("20261204000000_validate_workspace_provider_models")).toMatch(
    /VALIDATE CONSTRAINT "workspaces_provider_models_object"/iu,
  );
});
