import { describe, expect, it } from "vitest";
import { wordCaptions } from "./media-alignment.js";
import { stillSource } from "./still-motion.js";
import { assemblyArguments } from "./media-filter.js";
describe("V5 media composition plan", () => {
  it("preserves the video timeline and mixes only narration and ducked music", () => {
    const args = assemblyArguments(
      [
        { path: "a.mp4", seconds: 5, fade: true },
        { path: "b.mp4", seconds: 5, fade: false },
      ],
      "voice.wav",
      "music.wav",
      "captions.ass",
      "final.mp4",
      10,
    );
    const filters = args[args.indexOf("-filter_complex") + 1]!;
    for (const expected of [
      "scale=1080:1920",
      "fps=24",
      "[music][duckkey]sidechaincompress",
      "[voice][ducked]amix=inputs=2:normalize=0,loudnorm=I=-14",
      "xfade=transition=fade:duration=0.25:offset=5",
      "tpad=stop_mode=clone",
      "subtitles=",
    ])
      expect(filters).toContain(expected);
    expect(filters.match(/\[\d+:a\]/g)).toEqual(["[2:a]", "[3:a]"]);
    for (const excluded of ["[ambience]", "anullsrc", "volume=-18dB"])
      expect(filters).not.toContain(excluded);
    expect(args).toContain("libx264");
    expect(args).not.toContain("-loop");
  });
  it("uses a fixed still image decoder with bounded dimensions", () => {
    expect(() => stillSource(Buffer.from("#EXTM3U"), "push-in")).toThrow("PNG or JPEG");
    const still = stillSource(Buffer.from([255, 216, 255, 0]), "pull-out");
    const args = assemblyArguments(
      [{ path: "image", seconds: 5, fade: false, still }],
      "voice.wav",
      "music.wav",
      "captions.ass",
      "final.mp4",
      5,
    );
    expect(args).toEqual(
      expect.arrayContaining(["image2", "none", "-max_pixels", "20000000", "mjpeg"]),
    );
    expect(args[args.indexOf("-filter_complex") + 1]).toContain("zoompan=z='1.12-");
  });

  it("renders aligned words within the safe zone and escapes ASS control sequences", () => {
    const ass = wordCaptions([{ text: "Hello{\\n}", start: 0.25, end: 1 }]);
    expect(ass).toContain("0:00:00.25,0:00:01.00");
    expect(ass).toContain("120,120,240");
    expect(ass).not.toContain("{\\n}");
  });
});
