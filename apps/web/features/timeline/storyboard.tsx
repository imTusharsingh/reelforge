"use client";

import { useState, type JSX } from "react";
import { ShotSpecSchema } from "../../../../packages/contracts/src/foundations";
import type { TimelineDetail } from "./client";
import { Badge, Button, Card } from "../../components/ui/primitives";
import { EmptyState, VideoPlayer } from "../../components/ui/studio";
import { dollars, stateLabel, stepRunStopped } from "./view-model";

export function Storyboard({
  detail,
  onRedo,
  busy,
}: {
  detail: TimelineDetail;
  onRedo?: ((ordinal: number, sourceStepId: string) => void) | undefined;
  busy: boolean;
}): JSX.Element {
  const [activeClip, setActiveClip] = useState<string>();
  const latest = new Map<string, TimelineDetail["steps"][number]>();
  for (const step of detail.steps) {
    if (!step.key.startsWith("shot-")) continue;
    const previous = latest.get(step.key);
    if (!previous || previous.attempt < step.attempt) latest.set(step.key, step);
  }
  const shots = [...latest.values()].sort((a, b) =>
    a.key.localeCompare(b.key, "en", { numeric: true }),
  );
  return (
    <section id="storyboard" className="rf-stack" tabIndex={-1}>
      <h2>Storyboard</h2>
      {shots.length === 0 && (
        <EmptyState title="No shots yet">
          <p>Shot previews appear after planning.</p>
        </EmptyState>
      )}
      <div className="rf-grid">
        {shots.map((step) => (
          <ShotCard
            key={step.id}
            step={step}
            stopped={stepRunStopped(detail.run.state)}
            media={shotMedia(detail, step)}
            remaining={detail.remainingReshoots[step.key] ?? 0}
            onRedo={onRedo}
            busy={busy}
            showClip={activeClip === step.id}
            selectClip={(visible) => setActiveClip(visible ? step.id : undefined)}
          />
        ))}
      </div>
    </section>
  );
}

function shotMedia(
  detail: TimelineDetail,
  step: TimelineDetail["steps"][number],
): TimelineDetail["artifactUrls"][number]["artifacts"] {
  const direct = detail.artifactUrls.find((entry) => entry.stepId === step.id)?.artifacts ?? [];
  if (direct.some((item) => item.contentType.startsWith("image/"))) return direct;
  const shot = ShotSpecSchema.safeParse(step.input);
  if (!shot.success) return direct;
  const key = `media:keyframe:${shot.data.ordinal}:v${shot.data.version}`;
  const keyframe = detail.steps
    .filter((item) => item.key === key && item.state === "SUCCEEDED")
    .reduce<typeof step | undefined>(
      (last, item) => (!last || last.attempt < item.attempt ? item : last),
      undefined,
    );
  const poster = detail.artifactUrls
    .find((entry) => entry.stepId === keyframe?.id)
    ?.artifacts.find((item) => item.contentType.startsWith("image/"));
  return poster ? [...direct, poster] : direct;
}

function ShotCard({
  step,
  stopped,
  media,
  remaining,
  onRedo,
  busy,
  showClip,
  selectClip,
}: {
  step: TimelineDetail["steps"][number];
  stopped: boolean;
  remaining: number;
  media: TimelineDetail["artifactUrls"][number]["artifacts"];
  onRedo: ((ordinal: number, sourceStepId: string) => void) | undefined;
  busy: boolean;
  showClip: boolean;
  selectClip: (visible: boolean) => void;
}): JSX.Element {
  const shot = ShotSpecSchema.safeParse(step.input);
  const clip = media.find((item) => item.contentType === "video/mp4");
  const poster = media.find((item) => item.contentType.startsWith("image/"));
  return (
    <Card className="rf-shot">
      <ShotPreview
        key={clip?.url.split("?")[0]}
        src={clip?.url}
        poster={poster?.url}
        label={shot.success ? `Shot ${shot.data.ordinal + 1}` : step.key}
        visible={showClip}
        select={selectClip}
      />
      <h3>{shot.success ? `Shot ${shot.data.ordinal + 1}` : step.key}</h3>
      <Badge>{stopped && step.state === "PENDING" ? "Not started" : stateLabel(step.state)}</Badge>
      <p>
        Attempt {step.attempt}
        {step.costMinor === null ? "" : ` · ${dollars(step.costMinor)}`}
      </p>
      {shot.success && shot.data.voLine && <p>{shot.data.voLine}</p>}
      {onRedo && shot.success && (
        <Button
          tone="secondary"
          disabled={busy || remaining === 0}
          onClick={() => onRedo(shot.data.ordinal, step.id)}
        >
          Redo shot
        </Button>
      )}
    </Card>
  );
}

function ShotPreview({
  src,
  poster,
  label,
  visible,
  select,
}: {
  src: string | undefined;
  poster: string | undefined;
  label: string;
  visible: boolean;
  select: (visible: boolean) => void;
}): JSX.Element {
  const [failed, setFailed] = useState(false);
  const [playback, setPlayback] = useState<string>();
  const playing = Boolean(src && visible && playback && !failed);
  return (
    <>
      {src && (
        <Button
          tone="secondary"
          aria-label={
            playing
              ? `Close ${label} preview`
              : failed
                ? `Retry ${label} preview`
                : `Play ${label} preview`
          }
          onClick={() => {
            setFailed(false);
            setPlayback(playing ? undefined : src);
            select(!playing);
          }}
        >
          {playing ? "Close preview" : failed ? "Retry preview" : "Play preview"}
        </Button>
      )}
      {playing ? (
        <div className="rf-frame">
          <video
            src={playback}
            poster={poster}
            aria-label={`${label} preview`}
            controls
            autoPlay
            playsInline
            onError={() => setFailed(true)}
          />
        </div>
      ) : (
        <VideoPlayer
          poster={poster}
          label={src || poster ? `${label} preview` : "Clip not ready"}
        />
      )}
      {failed && <span role="status">Clip could not load. Try the preview again.</span>}
    </>
  );
}
