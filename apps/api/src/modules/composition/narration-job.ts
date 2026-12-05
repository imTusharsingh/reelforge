import { runProviderModels } from "../openai/run-provider-models.js";
import type { MediaJobs } from "../scene-media/media-jobs.js";
import type { MediaPorts } from "../scene-media/media-ports.js";
import { audioCosts } from "../scene-media/media-prices.js";
import type { Context, Run } from "../runs/runs.types.js";

export function submitNarration(
  jobs: MediaJobs,
  context: Context,
  run: Run,
  tts: Awaited<ReturnType<MediaPorts["get"]>>["tts"],
  voice: string,
  text: string,
  seconds: number,
  fullAudio = false,
): ReturnType<MediaJobs["tick"]> {
  return jobs.tick(
    context,
    run,
    "narration",
    tts,
    { text, voice, ...(fullAudio && { fullAudio }) },
    audioCosts(seconds).narration,
    runProviderModels(run.inputSnapshot).tts,
    "channel-narrator:v1",
    seconds,
  );
}
