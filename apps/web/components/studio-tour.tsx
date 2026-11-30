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
import { TourFinish } from "./tour-finish";

type Step = { title: string; copy: string; anchors: string; path?: string; readOnlyCopy?: string };
const steps: readonly Step[] = [
  {
    title: "Start in a workspace",
    anchors: '[data-tour-anchor="workspace"]',
    copy: "Your workspace holds channels, Shorts, budgets, and publishing connections. Use this switch to move between workspaces.",
  },
  {
    title: "Find Settings in the navigation",
    path: "/",
    anchors: 'aside [data-tour-anchor="settings-nav"], [data-tour-anchor="studio-menu"]',
    copy: "Choose Settings in the sidebar. On a phone, open Menu and choose Settings. Next opens Settings.",
  },
  {
    title: "Find the Channel Brief tab",
    path: "/settings",
    anchors: '[data-tour-anchor="channel-brief-tab"]',
    copy: "Settings opens on Provider keys. Choose Channel Brief next to it. Next opens that tab.",
  },
  {
    title: "Choose a channel",
    path: "/settings/channel",
    anchors: '#studio-channel, main a[href="/onboarding"], [data-tour-anchor="brief"]',
    copy: "Use the Channel dropdown to pick a Brief. If there’s no channel yet, choose Set up a channel.",
  },
  {
    title: "Queue a new Short",
    path: "/",
    anchors: '[data-tour-anchor="create"], [data-tour-anchor="studio"]',
    readOnlyCopy:
      "This workspace is read-only for you. An editor or owner uses New Short to queue a run.",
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
  const close = (restoreFocus = true): void => {
    saveJourney(workspaceId, "dismissed");
    setRunning(false);
    if (restoreFocus) requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  return (
    <TourContext.Provider value={{ id, trigger, offer, start: () => setRunning(true) }}>
      {children}
      {running && (
        <TourOverlay id={id} workspaceId={workspaceId} editable={editable} close={close} />
      )}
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
  workspaceId,
  editable,
  close,
}: {
  id: string;
  workspaceId: string;
  editable: boolean;
  close: (restoreFocus?: boolean) => void;
}): JSX.Element {
  const [index, setIndex] = useState(0);
  const step = steps[index]!;
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const path = usePathname();
  const ready = !step.path || path === step.path;
  const geometry = useTourSpotlight(ready ? step.anchors : null, panel);
  const { spotlight, viewport, panelHeight } = geometry;
  const { pacing, go } = useTourPacing({ path, ready, geometry, setIndex, close });
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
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
        <TourCard
          id={id}
          index={index}
          editable={editable}
          pacing={pacing}
          ready={ready}
          visit={go}
          workspaceId={workspaceId}
          close={close}
        />
      </div>
    </dialog>
  );
}

function useTourPacing({
  path,
  ready,
  geometry,
  setIndex,
  close,
}: {
  path: string | null;
  ready: boolean;
  geometry: Pick<ReturnType<typeof useTourSpotlight>, "anchor" | "measured">;
  setIndex: (index: number) => void;
  close: () => void;
}): { pacing: boolean; go: (next: number) => void } {
  const router = useRouter();
  const locked = useRef(false);
  const [pacing, setPacing] = useState(false);
  const release = useCallback((): void => {
    locked.current = false;
    setPacing(false);
  }, []);
  const { anchor, measured } = geometry;
  useEffect(() => {
    if (!pacing || !ready || !measured) return;
    // An async replacement of a fallback heading restarts the pause at the actual control.
    const settle = window.setTimeout(release, anchor ? 550 : 1000);
    return (): void => window.clearTimeout(settle);
  }, [pacing, ready, measured, anchor, release]);
  useEffect(() => {
    if (!pacing) return;
    const timeout = window.setTimeout(release, 6500);
    return (): void => window.clearTimeout(timeout);
  }, [pacing, release]);
  const go = (next: number): void => {
    if (locked.current) return;
    if (next >= steps.length) {
      close();
      return;
    }
    const destination = steps[next]?.path;
    if (destination && destination !== path && !requestNavigationIntent("route", destination))
      return;
    locked.current = true;
    setPacing(true);
    setIndex(next);
    if (destination && destination !== path) router.push(destination, { scroll: false });
  };
  return { pacing, go };
}

type TourControls = {
  workspaceId: string;
  index: number;
  editable: boolean;
  pacing: boolean;
  visit: (step: number) => void;
  close: (restoreFocus?: boolean) => void;
};

function TourCard({
  id,
  ready,
  ...controls
}: TourControls & { id: string; ready: boolean }): JSX.Element {
  const { index, editable, pacing, close } = controls;
  const step = steps[index]!;
  return (
    <>
      <div className="rf-toolbar">
        <p className="rf-eyebrow">
          Studio tour · {index + 1} of {steps.length}
        </p>
        <Button tone="ghost" onClick={() => close()}>
          Skip tour
        </Button>
      </div>
      <div aria-live="polite" aria-atomic="true">
        <h2 id={`${id}-heading`}>{step.title}</h2>
        <p>{editable ? step.copy : (step.readOnlyCopy ?? step.copy)}</p>
      </div>
      {!ready && (
        <p role="status" className="rf-muted">
          {pacing
            ? "Opening this section…"
            : "This section hasn’t opened. You can continue or skip the tour."}
        </p>
      )}
      <TourFooter {...controls} />
    </>
  );
}

function TourFooter({
  workspaceId,
  index,
  editable,
  pacing,
  visit,
  close,
}: TourControls): JSX.Element {
  const finish = index === steps.length - 1;
  return (
    <>
      {finish && (
        <TourFinish
          workspaceId={workspaceId}
          editable={editable}
          enabled={!pacing}
          onNavigate={() => close(false)}
        />
      )}
      <div className="rf-actions">
        <Button tone="secondary" disabled={index === 0 || pacing} onClick={() => visit(index - 1)}>
          Back
        </Button>
        <Button
          tone={finish ? "secondary" : "primary"}
          disabled={pacing}
          onClick={() => visit(index + 1)}
        >
          {finish ? "Finish tour" : "Next"}
        </Button>
      </div>
    </>
  );
}
