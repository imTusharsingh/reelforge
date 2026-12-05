import { ProviderFailure, type BackgroundTextResult } from "@reelforge/ai-providers";
import { vi } from "vitest";
import type { Tenant } from "../runs/runs.fixture.js";
import { planningFixture, scriptFixture, shotsFixture } from "../script/planning.fixture.js";
import { fakeMediaPorts } from "./media-recovery.fixture.js";

const key = "media:text:director";
export const googleId = "background-director-fixture";
export const narrator = {
  providerId: "gemini" as const,
  voiceId: "fixture",
  language: "English",
  pace: 1,
};

type DirectorFixture = {
  native: ReturnType<typeof fakeMediaPorts>;
  post: ReturnType<typeof vi.fn>;
  read: ReturnType<typeof vi.fn>;
  readResult: <T>(
    providerJobId: string,
    dispatchKey: string,
    parse: (value: unknown) => T,
  ) => Promise<BackgroundTextResult<T>>;
  step: () => Promise<import("../runs/runs.types.js").Step>;
  finish: () => void;
};

export function nativeFor(t: Tenant, loseId = false): DirectorFixture {
  const shots = shotsFixture({ ...planningFixture(), runId: t.run.id, brief: t.brief }).map(
    (shot, ordinal) => ({
      ...shot,
      workspaceId: t.context.workspaceId,
      durationSeconds:
        Math.floor(t.brief.targetDurationSeconds / 6) +
        (ordinal < t.brief.targetDurationSeconds % 6 ? 1 : 0),
      transition: ordinal === 0 ? "crossfade" : "cut",
    }),
  );
  const native = fakeMediaPorts(
    t.context.workspaceId,
    t.storage,
    {
      clip: Buffer.from("clip"),
      image: Buffer.from("89504e470d0a1a0a", "hex"),
      audio: Buffer.from("audio"),
    },
    [
      scriptFixture(),
      {
        character: null,
        styleFrame: "Original illustration",
        keyframePrompts: shots.map(() => "A leaf"),
      },
    ],
  );
  const post = vi.fn(async (_spec: unknown, _dispatchKey: string, sent: () => Promise<void>) => {
    await sent();
    if (loseId) throw new ProviderFailure("OUTAGE", true);
    return googleId;
  });
  let done = false;
  const readResult: DirectorFixture["readResult"] = async <T>(
    providerJobId: string,
    dispatchKey: string,
    parse: (value: unknown) => T,
  ): Promise<BackgroundTextResult<T>> =>
    done
      ? {
          status: "completed",
          result: {
            providerJobId,
            dispatchKey,
            output: parse(shots),
            usage: { output_tokens: 15 },
          },
        }
      : { status: "pending" };
  const read = vi.fn(readResult);
  Object.assign(native.text, { submitPaidBackground: post, readBackground: read });
  const step = (): ReturnType<DirectorFixture["step"]> =>
    t.db.videoRunStep.findFirstOrThrow({ where: { runId: t.run.id, key } });
  return {
    native,
    post,
    read,
    readResult,
    step,
    finish: (): void => {
      done = true;
    },
  };
}
