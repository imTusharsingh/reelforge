import { describe, expect, it } from "vitest";
import { S3StorageAdapter } from "./s3-storage.adapter.js";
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

describe("private object storage configuration", () => {
  const base = {
    STORAGE_DRIVER: "s3",
    STORAGE_S3_BUCKET: "private-media",
    STORAGE_S3_REGION: "auto",
  };
  const r2 = {
    ...base,
    STORAGE_S3_ACCESS_KEY_ID: "fixture",
    STORAGE_S3_SECRET_ACCESS_KEY: "fixture",
    STORAGE_S3_ENDPOINT: "https://account.r2.cloudflarestorage.com",
  };

  it("constructs the S3 path without requiring a persistent local mount", () => {
    expect(createStorageAdapter({ ...r2, NODE_ENV: "production" })).toBeInstanceOf(
      S3StorageAdapter,
    );
  });

  it("rejects incomplete configuration without falling back to local storage", () => {
    expect(() => createStorageAdapter({ STORAGE_DRIVER: "s3" })).toThrow("requires STORAGE_S3");
    expect(() => createStorageAdapter({ ...r2, STORAGE_S3_ACCESS_KEY_ID: undefined })).toThrow(
      "as a pair",
    );
    expect(() =>
      createStorageAdapter({ ...base, STORAGE_S3_ENDPOINT: r2.STORAGE_S3_ENDPOINT }),
    ).toThrow("explicit storage credentials");
    expect(() =>
      createStorageAdapter({ ...r2, STORAGE_S3_ENDPOINT: "http://storage.example" }),
    ).toThrow("must be an HTTPS origin");
  });
});
