const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");
const { tmpdir } = require("node:os");

if (process.env.RF_TEST_LOCAL !== "1") assert.equal(process.arch, "arm64");
const root = mkdtempSync(join(tmpdir(), "rf-native-arm-"));
const workspaceId = "8448b925-3e38-4455-9c33-91ce2302be5c";
const store = join(root, "assets");
const workspace = join(store, workspaceId);
const first = "Imagine a tiny satellite circling the Earth every ninety minutes. From its window mountains look like wrinkles and rivers shine like ribbons.";
const final = "Each sunrise sweeps across the horizon in seconds. The satellite carries a camera that helps scientists track storms watch forests and learn how our planet changes over time.";
const run = (command, args, options = {}) => execFileSync(command, args, { timeout: 240_000, ...options });
const ff = (args) => run("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args]);
const json = (command, args, options) => JSON.parse(run(command, args, options).toString());
const probe = (path) => json("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", path]);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const mk = (name) => join(root, name);
function stage(path) {
  const checksumSha256 = sha(readFileSync(path));
  const objectKey = "runs/permanent/" + checksumSha256;
  const dest = join(workspace, objectKey);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(path, dest);
  return { objectKey, checksumSha256 };
}
function verify(pointer) {
  const path = join(workspace, pointer.objectKey);
  const bytes = readFileSync(path);
  assert.equal(bytes.length, pointer.byteSize);
  assert.equal(sha(bytes), pointer.checksumSha256);
  return path;
}
function whiteAt(path, seconds) {
  const frame = ff(["-ss", String(seconds), "-i", path, "-vf", "crop=1080:180:0:1510", "-frames:v", "1", "-threads", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
  assert.equal(frame.length, 1080 * 180 * 3);
  let count = 0;
  for (let i = 0; i < frame.length; i += 3) if (frame[i] > 200 && frame[i+1] > 200 && frame[i+2] > 200) count++;
  return count;
}
async function main() {
try {
  const a = mk("part-a.wav"), b = mk("part-b.wav"), voice = mk("voice.wav");
  const music = mk("music.wav"), clip = mk("clip.mp4");
  for (const [file, text] of [[a, first], [b, final]]) run("espeak", ["-v", "en", "-s", "175", "-w", file, text]);
  const pause = 2.2;
  ff(["-i", a, "-f", "lavfi", "-t", String(pause), "-i", "anullsrc=r=22050:cl=mono", "-i", b, "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1", "-ar", "22050", voice]);
  ff(["-f", "lavfi", "-i", "sine=frequency=220:duration=30", music]);
  ff(["-f", "lavfi", "-i", "testsrc2=s=720x736:r=24:d=10", "-vf", "pad=720:1280:0:128:black", "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", clip]);
  const transcript = first + " " + final;
  const footage = stage(clip);
  const manifest = mk("manifest.json");
  writeFileSync(manifest, JSON.stringify({
    schemaVersion: 1, workspaceId,
    runId: "dcc6f193-a20f-4368-95e1-69b191df8df9",
    attemptId: "e7bb94e8-751f-43ed-9de5-5d7fc6b6e12c",
    clips: Array.from({ length: 3 }, () => ({ receipt: footage, seconds: 10, transition: "cut" })),
    narration: stage(voice), music: stage(music), transcript, language: "English", pace: 1,
  }));
  const env = { PATH: process.env.PATH, NODE_ENV: "production", STORAGE_DRIVER: "local", STORAGE_LOCAL_ROOT: store, ALIGNMENT_PYTHON_PATH: process.env.ALIGNMENT_PYTHON_PATH, HOME: root };
  let receipt;
  try {
    receipt = json("node", ["apps/api/dist/render-task/main.js", manifest], { env });
  } catch (error) {
    // The production CLI deliberately redacts its exception; diagnose only the
    // generated offline fixture with the same unmodified compiled entry points.
    const load = path => import(resolve("apps/api/dist", path));
    await import(resolve("apps/api/node_modules/reflect-metadata/Reflect.js"));
    const { runRenderTask } = await load("render-task/render-task.js");
    const { createStorageAdapter } = await load("modules/asset/storage/storage.factory.js");
    const { LocalWordAligner } = await load("modules/composition/media-alignment.js");
    const { MediaRenderer } = await load("modules/composition/media-render.js");
    const { SpawnProcessRunner } = await load("modules/composition/composition.engine.js");
    const { mediaRuntimeGate } = await load("modules/composition/media-runtime.js");
    const storage = createStorageAdapter(env);
    await mediaRuntimeGate.activate();
    await runRenderTask(JSON.parse(readFileSync(manifest)), new MediaRenderer(storage, new SpawnProcessRunner(), new LocalWordAligner()), storage);
    throw error;
  }
  const result = JSON.parse(readFileSync(verify(receipt)));
  const video = verify(result.video);
  const cover = readFileSync(verify(result.cover));
  assert.equal(cover.subarray(0, 2).toString("hex"), "ffd8");
  const media = probe(video);
  const stream = media.streams.find(s => s.codec_type === "video");
  assert.deepEqual([stream.codec_name, stream.width, stream.height], ["h264", 1080, 1920]);
  assert.ok(media.streams.some(s => s.codec_type === "audio"));
  assert.ok(Math.abs(Number(media.format.duration) - 30) < 0.15);
  assert.equal(result.duration, 30);
  assert.equal(result.words.map(w => w.text).join(" "), transcript);
  assert.equal(result.cues.map(c => c.text).join(" "), transcript);
  const pauseMid = Number(probe(a).format.duration) + pause/2;
  const paced = mk("paced-diagnostic.wav");
  ff(["-i", voice, "-af", "atempo=1", "-t", "30", "-ar", "16000", "-ac", "1", paced]);
  const detection = require("node:child_process").spawnSync("ffmpeg", ["-nostdin", "-i", paced, "-af", "silencedetect=n=-45dB:d=0.8", "-f", "null", "-"], {encoding: "utf8"});
  assert.equal(detection.status, 0, detection.stderr);
  const silenceLines = detection.stderr.split("\n").filter(l => l.includes("silence_"));
  console.log("SILENCE", silenceLines);
  const silenceStarts = silenceLines.flatMap(l => [...l.matchAll(/silence_start: ([0-9.]+)/g)].map(m => Number(m[1])));
  const silenceEnds = silenceLines.flatMap(l => [...l.matchAll(/silence_end: ([0-9.]+)/g)].map(m => Number(m[1])));
  assert.ok(silenceStarts.some((start, i) => start < pauseMid && silenceEnds[i] > pauseMid), "expected intentional pause not found in paced narration");
  const { captionPhrases } = await import(resolve("apps/api/dist/modules/composition/phrase-captions.js"));
  for (const [kind, chunks] of [["words", transcript.split(/\s+/u)], ["phrases", captionPhrases(transcript)], ["nonspeech-removed", captionPhrases(transcript)]]) {
    const txt = mk(kind + ".txt"), out = mk(kind + ".json");
    writeFileSync(txt, chunks.join("\n"));
    run(process.env.ALIGNMENT_PYTHON_PATH, ["-m", "aeneas.tools.execute_task", paced, txt, "task_language=eng|is_text_type=plain|os_task_file_format=json|task_adjust_boundary_no_zero=" + (kind === "words" ? "False" : "True") + (kind === "nonspeech-removed" ? "|task_adjust_boundary_nonspeech_min=1.000|task_adjust_boundary_nonspeech_string=REMOVE" : ""), out, "-r=ffmpeg_sample_rate=22050|mfcc_mask_nonspeech=True|aba_no_zero_duration=0.080|ffmpeg_path=ffmpeg|ffprobe_path=ffprobe|cew=False"]);
    console.log(kind, JSON.parse(readFileSync(out)).fragments.filter(f => Number(f.end) > pauseMid - 3 && Number(f.begin) < pauseMid + 3));
  }
  console.log("CUES_AUDIT", result.cues, "PAUSE_PIXELS", whiteAt(video, pauseMid), "FINAL_PIXELS", whiteAt(video, (result.cues.at(-1).start + result.cues.at(-1).end)/2));
  assert.ok(result.cues.every(c => !(c.start < pauseMid && c.end > pauseMid)), "caption spills into the intentional pause");
  const last = result.cues.at(-1);
  assert.ok(last.text.endsWith("over time."));
  assert.ok(last.start > pauseMid + 3 && last.end < 29.5);
  assert.ok(whiteAt(video, (last.start + last.end)/2) > 100, "final cue not visibly rendered");
  assert.equal(whiteAt(video, pauseMid), 0, "pause contains visible caption pixels");
  assert.equal(whiteAt(video, last.end + 0.25), 0, "final caption lingers");
  const digestAt = t => ff(["-ss", String(t), "-i", video, "-vf", "crop=500:500:0:320", "-frames:v", "1", "-f", "framemd5", "pipe:1"]).toString().split("\n").filter(s => s && !s.startsWith("#")).at(-1).split(",").at(-1).trim();
  assert.notEqual(digestAt(2), digestAt(4), "output footage is not moving");
  console.log(JSON.stringify({ architecture: process.arch, duration: result.duration, video: "1080x1920 H.264 with audio", cover: "JPEG", cueCount: result.cues.length, pauseMid, finalCue: last, stageReceiptsVerified: true }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
}
main().catch(error => { console.error(error); process.exitCode = 1; });
