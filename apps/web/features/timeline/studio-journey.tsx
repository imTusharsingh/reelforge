"use client";

import { useEffect, useId, useRef, useState, type JSX } from "react";
import { StudioLink } from "../../components/studio-link";
import { Button, Card } from "../../components/ui/primitives";
import { readJourney, saveJourney } from "../../lib/studio-journey";

const steps = [
  {
    label: "Set up",
    heading: "Give your channel a Brief",
    text: "A Channel Brief tells ReelForge who you’re making Shorts for. Set your topic, audience, language, narrator voice, video length, and budget limits. Update the Brief later in Settings → Channel Brief.",
    href: "/settings/channel",
    link: "Open channel settings",
  },
  {
    label: "Create",
    heading: "Queue your first Short",
    text: "In Studio, choose New Short and select a channel. Check the saved Brief, video length, and hard cap before you choose Queue Short. Once queued, generation can use paid provider credits.",
  },
  {
    label: "Track",
    heading: "Follow the run as it comes together",
    text: "Open the Short in Studio. The live timeline shows planning, scripting, shot creation, and assembly of video, narration, and captions. If it pauses, check the suggested next step and Run budget before resuming.",
  },
  {
    label: "Review",
    heading: "Watch and decide",
    text: "Open Review queue to watch the preview and read the Critic’s recommendation. An editor or owner can approve or reject the Short. Approval does not post the video, and required checks can block approval.",
    href: "/approvals",
    link: "Open Review queue",
  },
  {
    label: "Publish",
    heading: "Schedule an approved Short",
    text: "In Schedule, choose an approved Short, a connected publishing account, and a time. Check the schedule for the upload status. If the workspace uses a dry run, it won’t publish publicly.",
    href: "/publishing",
    link: "Open Schedule",
  },
] as const;

export function StudioJourney({
  workspaceId,
  mayAutoOpen,
  empty,
}: {
  workspaceId: string;
  mayAutoOpen: boolean;
  empty: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const manualOpen = useRef(false);
  useEffect(() => {
    if (!mayAutoOpen) return;
    const preference = readJourney(workspaceId);
    if (preference === "offered" || (preference === undefined && empty)) setOpen(true);
  }, [workspaceId, mayAutoOpen, empty]);
  useEffect(() => {
    if (!open && restoreFocus.current) {
      restoreFocus.current = false;
      opener.current?.focus();
    }
  }, [open]);
  const close = (): void => {
    saveJourney(workspaceId, "dismissed");
    restoreFocus.current = true;
    manualOpen.current = false;
    setOpen(false);
  };
  return open ? (
    <JourneySteps id={id} close={close} focusHeading={manualOpen.current} readOnly={!mayAutoOpen} />
  ) : (
    <div className="rf-journey-entry">
      <Button
        ref={opener}
        tone="secondary"
        onClick={() => {
          manualOpen.current = true;
          setOpen(true);
        }}
      >
        Getting started guide
      </Button>
    </div>
  );
}

function JourneySteps({
  id,
  close,
  focusHeading,
  readOnly,
}: {
  id: string;
  close: () => void;
  focusHeading: boolean;
  readOnly: boolean;
}): JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusHeading) heading.current?.focus();
  }, [focusHeading]);
  const [position, setPosition] = useState(0);
  const step = steps[position]!;
  return (
    <section aria-labelledby={id}>
      <Card className="rf-journey">
        <header className="rf-toolbar">
          <div>
            <p className="rf-eyebrow">Getting started</p>
            <h2 id={id} ref={heading} tabIndex={-1}>
              Make your first Short
            </h2>
          </div>
          <Button tone="ghost" onClick={close}>
            Skip guide
          </Button>
        </header>
        {readOnly && (
          <p className="rf-muted">
            You can follow along. An editor or owner handles creation and publishing.
          </p>
        )}
        <JourneyProgress position={position} />
        <div className="rf-journey-copy" aria-live="polite" aria-atomic="true">
          <p className="rf-muted">
            Step {position + 1} of {steps.length}
          </p>
          <h3>{step.heading}</h3>
          <p>{step.text}</p>
        </div>
        <JourneyControls position={position} onPosition={setPosition} onDone={close} />
      </Card>
    </section>
  );
}

function JourneyControls({
  position,
  onPosition,
  onDone,
}: {
  position: number;
  onPosition: (value: number) => void;
  onDone: () => void;
}): JSX.Element {
  const last = position === steps.length - 1;
  const step = steps[position]!;
  return (
    <footer className="rf-toolbar">
      <div className="rf-actions">
        <Button tone="secondary" disabled={position === 0} onClick={() => onPosition(position - 1)}>
          Back
        </Button>
        <Button onClick={() => (last ? onDone() : onPosition(position + 1))}>
          {last ? "Done" : "Next"}
        </Button>
      </div>
      {"href" in step && <StudioLink href={step.href}>{step.link}</StudioLink>}
    </footer>
  );
}

function JourneyProgress({ position }: { position: number }): JSX.Element {
  return (
    <ol className="rf-journey-steps" aria-label="Guide steps">
      {steps.map(({ label }, index) => (
        <li key={label} aria-current={index === position ? "step" : undefined}>
          <span>{index + 1}</span> {label}
        </li>
      ))}
    </ol>
  );
}
