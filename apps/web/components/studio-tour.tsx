"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { Button } from "./ui/primitives";
import { Icon } from "./ui/icon";
import { requestNavigationIntent } from "./studio-navigation";
import { readJourney, saveJourney } from "../lib/studio-journey";
import { useTourSpotlight, placeTourCard } from "./tour-spotlight";

type Step = { title: string; copy: string; anchors: string; path?: string };
const steps: readonly Step[] = [
  {
    title: "Start in a workspace",
    anchors: '[data-tour-anchor="workspace"]',
    copy: "Your workspace holds channels, Shorts, budgets, and publishing connections. Use this switch to move between workspaces.",
  },
  {
    title: "Set up a Channel Brief",
    path: "/settings/channel",
    anchors: '#studio-channel, main a[href="/onboarding"], [data-tour-anchor="brief"]',
    copy: "Pick a channel to set the audience, language, voice, length, and budget for its Shorts. If there’s no channel yet, start with Set up a channel.",
  },
  {
    title: "Queue a new Short",
    path: "/",
    anchors: '[data-tour-anchor="create"], [data-tour-anchor="studio"]',
    copy: "New Short lets you select a channel and check the saved Brief and hard cap before you queue. Queuing can use paid provider credits; the tour never queues anything.",
  },
  {
    title: "Follow the live run",
    path: "/",
    anchors: '[data-tour-anchor="track"], [data-tour-anchor="studio"]',
    copy: "Open a Short here to follow planning, script, shots, and assembly. If the run pauses, the timeline explains what to check before resuming.",
  },
  {
    title: "Review and approve",
    path: "/approvals",
    anchors: '[data-tour-anchor="review-item"], [data-tour-anchor="review-queue"]',
    copy: "Open a Short in the Review queue to watch it and see the Critic’s checks. Editors and owners can approve or reject it. Approval is not publication.",
  },
  {
    title: "Check the publishing schedule",
    path: "/publishing",
    anchors: '[data-tour-anchor="schedule"]',
    copy: "Follow an approved Short’s publishing slot here. Check the scheduled time, the connected account, and whether the upload needs attention. Dry runs do not publish publicly.",
  },
];

type TourControl = {
  id: string;
  start: () => void;
  offer: () => void;
  trigger: RefObject<HTMLButtonElement | null>;
};
const TourContext = createContext<TourControl | null>(null);

export function StudioTourProvider({
  workspaceId,
  editable,
  children,
}: {
  workspaceId: string;
  editable: boolean;
  children: ReactNode;
}): JSX.Element {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [running, setRunning] = useState(false);
  const offer = useCallback((): void => {
    if (editable && readJourney(workspaceId) !== "dismissed") setRunning(true);
  }, [workspaceId, editable]);
  useEffect(() => {
    if (readJourney(workspaceId) === "offered") offer();
  }, [workspaceId, offer]);
  const close = (): void => {
    saveJourney(workspaceId, "dismissed");
    setRunning(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  return (
    <TourContext.Provider value={{ id, trigger, offer, start: () => setRunning(true) }}>
      {children}
      {running && <TourOverlay id={id} editable={editable} close={close} />}
    </TourContext.Provider>
  );
}

export function StudioTourTrigger(): JSX.Element | null {
  const tour = useContext(TourContext);
  if (!tour) return null;
  return (
    <Button
      ref={tour.trigger}
      tone="ghost"
      className="rf-tour-trigger"
      onClick={tour.start}
      aria-label="Take the studio tour"
      title="Take the studio tour"
      aria-haspopup="dialog"
      aria-controls={tour.id}
    >
      <Icon name="info" />
      <span>Tour</span>
    </Button>
  );
}

export function useStudioTourOffer(eligible: boolean): void {
  const offer = useContext(TourContext)?.offer;
  useEffect(() => {
    if (eligible) offer?.();
  }, [eligible, offer]);
}

function TourOverlay({
  id,
  editable,
  close,
}: {
  id: string;
  editable: boolean;
  close: () => void;
}): JSX.Element {
  const [index, setIndex] = useState(0);
  const step = steps[index]!;
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const path = usePathname();
  const router = useRouter();
  const ready = !step.path || path === step.path;
  const { spotlight, viewport, panelHeight } = useTourSpotlight(ready ? step.anchors : null, panel);
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  const go = (next: number): void => {
    if (next >= steps.length) {
      close();
      return;
    }
    const destination = steps[next]?.path;
    if (destination && destination !== path) {
      if (!requestNavigationIntent("route", destination)) return;
      router.push(destination, { scroll: false });
    }
    setIndex(next);
  };
  return (
    <dialog
      id={id}
      className="rf-tour"
      ref={dialog}
      aria-labelledby={`${id}-heading`}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      {spotlight ? (
        <div aria-hidden="true" className="rf-tour-spotlight" style={spotlight} />
      ) : (
        <div aria-hidden="true" className="rf-tour-shade" />
      )}
      <div
        className="rf-tour-panel"
        ref={panel}
        style={placeTourCard(spotlight, viewport, panelHeight)}
      >
        <TourCard id={id} index={index} editable={editable} visit={go} skip={close} />
      </div>
    </dialog>
  );
}

function TourCard({
  id,
  index,
  editable,
  visit,
  skip,
}: {
  id: string;
  index: number;
  editable: boolean;
  visit: (step: number) => void;
  skip: () => void;
}): JSX.Element {
  const step = steps[index]!;
  return (
    <>
      <div className="rf-toolbar">
        <p className="rf-eyebrow">
          Studio tour · {index + 1} of {steps.length}
        </p>
        <Button tone="ghost" onClick={skip}>
          Skip tour
        </Button>
      </div>
      <div aria-live="polite" aria-atomic="true">
        <h2 id={`${id}-heading`}>{step.title}</h2>
        <p>
          {!editable && index === 2
            ? "This workspace is read-only for you. An editor or owner uses New Short to queue a run."
            : step.copy}
        </p>
      </div>
      <div className="rf-actions">
        <Button tone="secondary" disabled={index === 0} onClick={() => visit(index - 1)}>
          Back
        </Button>
        <Button onClick={() => visit(index + 1)}>
          {index === steps.length - 1 ? "Finish tour" : "Next"}
        </Button>
      </div>
    </>
  );
}
