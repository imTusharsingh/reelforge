"use client";

import { useEffect, useState, type JSX } from "react";
import { BriefClient } from "../features/brief/client";
import { PublishingClient } from "../features/publishing/api";
import { StudioLink } from "./studio-link";

type Destination = "channel" | "brief" | "short";
type FinishState = Destination | "loading" | "unavailable" | "read-only";
const actions = {
  channel: { href: "/onboarding", label: "Set up a channel" },
  brief: { href: "/settings/channel", label: "Open Channel Briefs" },
  short: { href: "/#new-short", label: "Go to New Short" },
  unavailable: { href: "/", label: "Back to Studio" },
  "read-only": { href: "/", label: "Back to Studio" },
};

async function nextDestination(workspaceId: string, signal: AbortSignal): Promise<Destination> {
  const channels = await new PublishingClient(workspaceId, "VIEWER", signal).channels();
  // Match the default selection in New Short and check only that channel's saved Briefs.
  const channel = channels.find(({ status }) => status !== "ARCHIVED");
  if (!channel) return "channel";
  const client = new BriefClient(workspaceId, (url, init) => fetch(url, { ...init, signal }));
  return (await client.briefs(channel.id)).length ? "short" : "brief";
}

export function TourFinish({
  workspaceId,
  editable,
  enabled,
  onNavigate,
}: {
  workspaceId: string;
  editable: boolean;
  enabled: boolean;
  onNavigate: () => void;
}): JSX.Element {
  const [result, setResult] = useState<FinishState>("loading");
  useEffect(() => {
    if (!editable) return;
    const controller = new AbortController();
    const { signal } = controller;
    void nextDestination(workspaceId, signal).then(
      (destination) => {
        if (!signal.aborted) setResult(destination);
      },
      () => {
        if (!signal.aborted) setResult("unavailable");
      },
    );
    return (): void => controller.abort();
  }, [workspaceId, editable]);

  const state = editable ? result : "read-only";
  if (state === "loading")
    return (
      <p className="rf-muted" role="status">
        Checking channel setup…
      </p>
    );
  const { href, label } = actions[state];
  return (
    <div className="rf-stack">
      {state === "brief" && (
        <p>Your default channel needs a saved Brief before you can queue a Short.</p>
      )}
      {state === "unavailable" && (
        <p>Channel setup couldn’t be checked. You can review it from Studio.</p>
      )}
      {state === "short" && <p>This opens Studio without starting a paid run.</p>}
      {enabled && (
        <StudioLink className="rf-button rf-button--primary" href={href} onNavigate={onNavigate}>
          {label}
        </StudioLink>
      )}
    </div>
  );
}
