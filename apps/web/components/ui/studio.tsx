"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from "react";
import { Button, Panel } from "./primitives";
import { Icon } from "./icon";

export function Modal({
  id,
  dialog,
  title,
  onClose,
  children,
}: {
  id?: string;
  dialog: RefObject<HTMLDialogElement | null>;
  title: string;
  onClose?: () => void;
  children: ReactNode;
}): JSX.Element {
  const titleId = useId();
  return (
    <dialog id={id} className="rf-dialog" ref={dialog} aria-labelledby={titleId} onClose={onClose}>
      <div className="rf-toolbar">
        <h2 id={titleId}>{title}</h2>
        <Button tone="ghost" onClick={() => dialog.current?.close()}>
          Close
        </Button>
      </div>
      {children}
    </dialog>
  );
}

export function EmptyState({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <Panel className="rf-empty">
      <span className="rf-empty-icon" aria-hidden="true">
        <Icon name="film" />
      </span>
      <h2>{title}</h2>
      {children}
    </Panel>
  );
}

export function Skeleton({ label }: { label: string }): JSX.Element {
  return (
    <div role="status" className="rf-loading-state" aria-atomic="true">
      <span className="rf-loading-label">
        <span className="rf-spinner" aria-hidden="true" />
        {label}
      </span>
      <span aria-hidden="true" className="rf-skeleton">
        <span />
        <span />
        <span />
      </span>
    </div>
  );
}

export function VideoPlayer({
  src,
  poster,
  label,
  preview = false,
}: {
  src?: string | undefined;
  poster?: string | undefined;
  label: string;
  preview?: boolean;
}): JSX.Element {
  const [failedVideo, setFailedVideo] = useState<string>();
  const [failedPoster, setFailedPoster] = useState<string>();
  const playable = Boolean(src && src !== failedVideo);
  const image = Boolean(poster && poster !== failedPoster && (!playable || preview));
  return (
    <div className={preview ? "rf-frame rf-frame--preview" : "rf-frame"}>
      {playable && !(preview && image) ? (
        <video
          src={src}
          poster={poster}
          aria-label={label}
          controls={!preview}
          preload="metadata"
          onError={() => setFailedVideo(src)}
          playsInline
        />
      ) : image ? (
        <RetryingPoster
          key={poster}
          src={poster!}
          alt={label}
          unavailable={() => setFailedPoster(poster)}
        />
      ) : (
        <span className="rf-frame-label">
          <Icon name="film" />
          {failedVideo || failedPoster ? "Media unavailable" : label}
        </span>
      )}
    </div>
  );
}

function RetryingPoster({
  src,
  alt,
  unavailable,
}: {
  src: string;
  alt: string;
  unavailable: () => void;
}): JSX.Element {
  const [attempt, setAttempt] = useState(0);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => (): void => clearTimeout(pending.current), []);
  const retry = (): void => {
    if (pending.current !== undefined) return;
    if (attempt >= 2) {
      unavailable();
      return;
    }
    pending.current = setTimeout(
      () => {
        pending.current = undefined;
        setAttempt((value) => value + 1);
      },
      350 * (attempt + 1),
    );
  };
  return <img key={attempt} src={src} alt={alt} loading="lazy" onError={retry} />;
}
