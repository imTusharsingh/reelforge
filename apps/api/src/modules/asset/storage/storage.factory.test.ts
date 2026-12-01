import { describe, expect, it } from "vitest";
import { createStorageAdapter } from "./storage.factory.js";

describe("production storage configuration", () => {
  it.each([undefined, "", "relative/storage"])("rejects unsafe production root %s", (root) => {
    expect(() =>
      createStorageAdapter({ NODE_ENV: "production", STORAGE_LOCAL_ROOT: root }),
    ).toThrow("STORAGE_LOCAL_ROOT must be an absolute path");
  });

  it("accepts an explicit mount in production and keeps the local development default", () => {
    expect(
      createStorageAdapter({ NODE_ENV: "production", STORAGE_LOCAL_ROOT: "/storage/reelforge" }),
    ).toBeDefined();
    expect(createStorageAdapter({ NODE_ENV: "development" })).toBeDefined();
  });
});
