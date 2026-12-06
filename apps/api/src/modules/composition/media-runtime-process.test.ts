import { beforeEach, expect, it, vi } from "vitest";
import { createMediaRuntimeGate } from "./media-runtime.js";
import { mediaProbeEnv as env, readyProbeOutput } from "./media-runtime.fixture.js";

const execute = vi.hoisted(() =>
  vi.fn<(file: string, args: string[]) => Promise<{ stdout: Buffer }>>(),
);

vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  // Node's execFile custom promisifier resolves stdout or rejects with the raw spawn error.
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) };
});

beforeEach(() => {
  execute.mockReset();
  execute.mockImplementation(async (file, args) => ({ stdout: readyProbeOutput(file, args) }));
});

it.each([
  [env.FFMPEG_PATH, "-filters"],
  [env.FFMPEG_PATH, "-filter_complex"],
  [env.FFPROBE_PATH, "-show_format"],
] as const)("classifies a raw %s %s spawn EAGAIN as retryable", async (binary, flag) => {
  const gate = createMediaRuntimeGate();
  await gate.activate(env);
  let unavailable = true;
  execute.mockImplementation(async (file, args) => {
    if (unavailable && file === binary && args.includes(flag))
      throw Object.assign(new Error("sensitive subprocess output"), {
        code: "EAGAIN",
        syscall: `spawn ${file}`,
      });
    return { stdout: readyProbeOutput(file, args) };
  });
  await expect(gate.prepareLanguage(() => "English", env)).rejects.toMatchObject({
    code: "LOCAL_RENDER_TRANSIENT",
    retryable: true,
    message: "Local media preflight was temporarily interrupted.",
  });
  unavailable = false;
  await expect(gate.prepareLanguage(() => "English", env)).resolves.toBeDefined();
});

it("keeps raw permanent spawn failures non-retryable without exposing subprocess output", async () => {
  execute.mockImplementation(async (file, args) => {
    if (file === env.FFMPEG_PATH)
      throw Object.assign(new Error("sensitive subprocess output"), {
        code: "ENOENT",
        syscall: `spawn ${file}`,
      });
    return { stdout: readyProbeOutput(file, args) };
  });
  await expect(createMediaRuntimeGate().activate(env)).rejects.toMatchObject({
    code: "MEDIA_TOOL_UNAVAILABLE",
    retryable: false,
    message: expect.stringContaining("FFmpeg with the subtitles filter"),
  });
});

it("retries an encode probe killed by the preflight timeout before admitting paid work", async () => {
  const gate = createMediaRuntimeGate();
  await gate.activate(env);
  let encodes = 0;
  execute.mockImplementation(async (file, args) => {
    if (file === env.FFMPEG_PATH && args.includes("-filter_complex") && ++encodes === 1)
      throw Object.assign(new Error("timed out"), { killed: true, signal: "SIGKILL", code: null });
    return { stdout: readyProbeOutput(file, args) };
  });
  const proof = await gate.prepareLanguage(() => "English", env);
  gate.assertFreshLanguage(() => "English", proof, env);
  expect(encodes).toBe(2);
});

it("retries a temporary FFmpeg resource error without exposing stderr or admitting spend", async () => {
  const gate = createMediaRuntimeGate();
  await gate.activate(env);
  let attempts = 0;
  let unavailable = true;
  execute.mockImplementation(async (file, args) => {
    if (file === env.FFMPEG_PATH && args.includes("-filter_complex")) {
      attempts++;
      if (unavailable)
        throw Object.assign(new Error("sensitive subprocess command"), {
          code: 1,
          stderr: Buffer.from(
            "Failed to inject frame into filter network: Resource temporarily unavailable\nsecret",
          ),
        });
    }
    return { stdout: readyProbeOutput(file, args) };
  });
  await expect(gate.prepareLanguage(() => "English", env)).rejects.toMatchObject({
    code: "MEDIA_TOOL_UNAVAILABLE",
    retryable: false,
    message: expect.stringMatching(
      /^Local media runtime is unavailable: FFmpeg\/FFprobe MP4 encode and inspection\./u,
    ),
  });
  expect(attempts).toBe(2);
  unavailable = false;
  await expect(gate.prepareLanguage(() => "English", env)).resolves.toBeDefined();
  expect(attempts).toBe(3);
});

it("shares the in-flight MP4 test across simultaneous admissions but rechecks later", async () => {
  const gate = createMediaRuntimeGate();
  await gate.activate(env);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let encodes = 0;
  let missingEncoder = false;
  execute.mockImplementation(async (file, args) => {
    if (file === env.FFMPEG_PATH && args.includes("-filter_complex")) {
      encodes++;
      expect(args[args.indexOf("-filter_complex_threads") + 1]).toBe("1");
      entered.resolve();
      await release.promise;
      if (missingEncoder)
        throw Object.assign(new Error("sensitive subprocess command"), {
          code: 1,
          stderr: Buffer.from("Unknown encoder 'libx264'"),
        });
    }
    return { stdout: readyProbeOutput(file, args) };
  });
  const pending = [1, 2, 3, 4, 5, 6].map(() => gate.prepareLanguage(() => "English", env));
  await entered.promise;
  release.resolve();
  const proofs = await Promise.all(pending);
  for (const proof of proofs) gate.assertFreshLanguage(() => "English", proof, env);
  expect(encodes).toBe(1);

  missingEncoder = true;
  await expect(gate.prepareLanguage(() => "English", env)).rejects.toMatchObject({
    code: "MEDIA_TOOL_UNAVAILABLE",
    retryable: false,
    message: expect.stringContaining("FFmpeg/FFprobe MP4 encode and inspection"),
  });
  expect(encodes).toBe(2);
});
