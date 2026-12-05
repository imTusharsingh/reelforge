import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { expect, vi } from "vitest";
import type { Tenant } from "./runs.fixture.js";

export async function assertFinalRedirect(
  app: INestApplication,
  t: Tenant,
  artifactRunId: string,
  token: string,
): Promise<void> {
  const final = await t.artifacts.put(
    t.context,
    "final",
    Buffer.from("offline completed final"),
    "video/mp4",
  );
  const step = await t.store.scoped(t.context).videoRunStep.create({
    data: {
      workspaceId: t.context.workspaceId,
      runId: artifactRunId,
      key: "local:assembly",
      state: "SUCCEEDED",
      idempotencyKey: randomUUID(),
      input: {},
      output: { storageArtifacts: [final] },
    },
  });
  const url = t.artifacts.sign(t.context, artifactRunId, step.id, final);
  const downstream = "https://fixture.invalid/final-version";
  const signer = vi.fn().mockResolvedValue(downstream);
  Object.defineProperty(t.storage, "signedVersionedDownload", {
    configurable: true,
    value: signer,
  });
  try {
    await request(app.getHttpServer() as never)
      .get(url)
      .expect(401);
    await request(app.getHttpServer() as never)
      .get(url.replace(/signature=[a-f0-9]+/u, "signature=invalid"))
      .set("Authorization", `Bearer ${token}`)
      .expect(403);
    expect(signer).not.toHaveBeenCalled();

    await request(app.getHttpServer() as never)
      .get(url)
      .redirects(0)
      .set("Authorization", `Bearer ${token}`)
      .set("Range", "bytes=0-")
      .expect("Location", downstream)
      .expect("Cache-Control", "private, no-store")
      .expect("Referrer-Policy", "no-referrer")
      .expect(307);
    expect(signer).toHaveBeenCalledTimes(1);
  } finally {
    Reflect.deleteProperty(t.storage, "signedVersionedDownload");
  }
}
