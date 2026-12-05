import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoragePort } from "../asset/storage/storage.port.js";
import { runArtifactSigningKey } from "./run-artifact-signing.js";
import { RunsArtifacts } from "./runs.artifacts.js";
import type { RunsStore } from "./runs.store.js";
import type { Artifact } from "./runs.types.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("run artifact signing", () => {
  it("requires a valid configured key in production", () => {
    expect(() => runArtifactSigningKey({ NODE_ENV: "production" })).toThrow("is required");
    expect(() => runArtifactSigningKey({ RUN_ARTIFACT_SIGNING_KEY: "wrong" })).toThrow("32 bytes");
    const key = randomBytes(32);
    const encoded = key.toString("base64url");
    expect(() => runArtifactSigningKey({ RUN_ARTIFACT_SIGNING_KEY: encoded + "=" })).toThrow(
      "unpadded",
    );
    expect(
      runArtifactSigningKey({ NODE_ENV: "production", RUN_ARTIFACT_SIGNING_KEY: encoded }),
    ).toEqual(key);
  });

  it("keeps signed downloads valid across instances, but still checks scope, expiry and key", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubEnv("RUN_ARTIFACT_SIGNING_KEY", randomBytes(32).toString("base64url"));
    const context = { workspaceId: randomUUID(), userId: randomUUID(), role: "OWNER" as const };
    const runId = randomUUID();
    const stepId = randomUUID();
    const body = Buffer.from("offline asset");
    const checksumSha256 = createHash("sha256").update(body).digest("hex");
    const artifact: Artifact = {
      kind: "final",
      contentType: "video/mp4",
      checksumSha256,
      objectKey: `runs/permanent/${checksumSha256}`,
      byteSize: body.length,
      expiresAt: null,
    };
    const storage: StoragePort = {
      putObject: vi.fn(),
      getObject: vi.fn().mockResolvedValue(body),
      deleteObject: vi.fn(),
    };
    const runLookup = vi.fn().mockResolvedValue({});
    const store = {
      get: runLookup,
      scoped: () => ({
        videoRunStep: {
          findFirst: vi.fn().mockResolvedValue({ output: { storageArtifacts: [artifact] } }),
        },
      }),
    } as unknown as RunsStore;

    const first = new RunsArtifacts(storage, store);
    const second = new RunsArtifacts(storage, store);
    const url = new URL(first.sign(context, runId, stepId, artifact), "http://localhost");
    const verified = (replica: RunsArtifacts, caller = context): ReturnType<RunsArtifacts["get"]> =>
      replica.get(
        caller,
        runId,
        stepId,
        checksumSha256,
        Number(url.searchParams.get("expires")),
        url.searchParams.get("signature")!,
      );
    const issuedAt = Date.now();
    vi.setSystemTime(issuedAt - 2_000);
    await expect(verified(second)).resolves.toMatchObject({ body });
    vi.setSystemTime(issuedAt - 6_000);
    await expect(verified(second)).rejects.toMatchObject({ status: 403 });
    vi.setSystemTime(issuedAt);
    await expect(verified(second, { ...context, workspaceId: randomUUID() })).rejects.toMatchObject(
      {
        status: 403,
      },
    );
    vi.stubEnv("RUN_ARTIFACT_SIGNING_KEY", randomBytes(32).toString("base64url"));
    await expect(verified(new RunsArtifacts(storage, store))).rejects.toMatchObject({
      status: 403,
    });
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    await expect(verified(second)).rejects.toMatchObject({ status: 403 });
    expect(runLookup).toHaveBeenCalledExactlyOnceWith(context, runId);
  });
});
