import { expect, vi } from "vitest";
import { ShotSpecSchema, type AlignedWord } from "@reelforge/contracts";
import { scriptFixture } from "../script/planning.fixture.js";
import type { runsFixture, Tenant } from "../runs/runs.fixture.js";
import type { Run, RunJob } from "../runs/runs.types.js";
import { bindMedia } from "./media-bindings.fixture.js";
import { fakeMediaPorts, fixtureSceneWords } from "./media-recovery.fixture.js";

function wave(seconds: number, voicedSeconds: number): Buffer {
  const body = Buffer.alloc(44 + seconds * 16000 * 2);
  body.write("RIFF");
  body.writeUInt32LE(body.length - 8, 4);
  body.write("WAVEfmt ", 8);
  body.writeUInt32LE(16, 16);
  body.writeUInt16LE(1, 20);
  body.writeUInt16LE(1, 22);
  body.writeUInt32LE(16000, 24);
  body.writeUInt32LE(32000, 28);
  body.writeUInt16LE(2, 32);
  body.writeUInt16LE(16, 34);
  body.write("data", 36);
  body.writeUInt32LE(body.length - 44, 40);
  for (let i = 44; i < 44 + voicedSeconds * 32000; i += 2)
    body.writeInt16LE(i % 96 < 48 ? 800 : -800, i);
  return body;
}

export type Setup = {
  t: Tenant;
  run: Run;
  job: RunJob;
  native: ReturnType<typeof fakeMediaPorts>;
  bindings: () => ReturnType<typeof bindMedia>;
};

export async function atShotPlanning(
  fixture: ReturnType<typeof runsFixture>,
  seconds: number,
  autonomy: "L1" | "L2" = "L2",
  target: 30 | 40 | 45 = 30,
  voicedSeconds = seconds,
): Promise<Setup> {
  const narrator = {
    providerId: "gemini" as const,
    voiceId: "fixture",
    language: "English",
    pace: 1,
  };
  const t = await fixture.tenant(autonomy, target, narrator);
  const run = t.run;
  const job = t.runs.job(t.context, run.id);
  if (autonomy === "L1") {
    await t.engine.process(job);
    await t.control.approve(t.context, run.id);
  }
  await t.engine.process(job);
  if (autonomy === "L1") {
    await t.engine.process(job);
    await t.control.approve(t.context, run.id);
  }
  await t.engine.process(job);
  expect((await t.store.get(t.context, run.id)).state).toBe("SHOT_PLANNING");
  const shots = await t.store.scoped(t.context).shotSpec.findMany({
    where: { runId: run.id },
    orderBy: { ordinal: "asc" },
  });
  const native = fakeMediaPorts(
    t.context.workspaceId,
    t.storage,
    {
      audio: wave(seconds, voicedSeconds),
      image: Buffer.from("image"),
      clip: Buffer.from("clip"),
    },
    [],
  );
  const bindings = (): ReturnType<typeof bindMedia> => {
    const media = bindMedia(t, native);
    vi.spyOn(media.planning, "saved").mockResolvedValue({
      script: scriptFixture(),
      manifest: {
        schemaVersion: "1.0",
        workspaceId: run.workspaceId,
        runId: run.id,
        briefId: t.brief.id,
        briefVersion: 1,
        narratorVoice: narrator,
        prompts: [],
        shots: shots.map(({ document }) => ShotSpecSchema.parse(document)),
      },
    });
    return media;
  };
  return { t, run, job, native, bindings };
}

export const syncedLengths = [6.5, 7, 7.5, 6.75, 7.25, 7];

export async function alignFixture(
  media: ReturnType<typeof bindMedia>,
  tenant: Tenant,
  run: Run,
  lengths = syncedLengths,
  lastWord = 39.4,
): Promise<AlignedWord[]> {
  const saved = (await media.planning.saved(tenant.context, run, tenant.brief))!;
  const { hook, beats, payoff, cta } = saved.script;
  const lines = [hook, ...beats, payoff, cta];
  vi.mocked(media.planning.saved).mockResolvedValue({
    ...saved,
    manifest: {
      ...saved.manifest,
      shots: saved.manifest.shots.map((shot, index) => ({ ...shot, voLine: lines[index]! })),
    },
  });
  return fixtureSceneWords(lines, lengths, lastWord);
}
