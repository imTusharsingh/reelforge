import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ProgressStream } from "./progress-stream";
import { Storyboard } from "./storyboard";
import { detail } from "./timeline.fixture";

it.each(["FAILED", "CANCELED", "GENERATING"] as const)(
  "labels never-dispatched shots correctly while the run is %s",
  (state) => {
    const data = { ...detail(), remainingReshoots: {} };
    data.run.state = state;
    data.run.pauseReason = state === "FAILED" ? "NARRATION_TOO_SHORT" : null;
    data.steps = [
      { ...data.steps[0]!, key: "shot-0", state: "PENDING" },
      { ...data.steps[0]!, id: crypto.randomUUID(), key: "media:narration", state: "SUCCEEDED" },
    ];
    const stream = renderToStaticMarkup(
      createElement(ProgressStream, { detail: data, connection: "Live" }),
    );
    const storyboard = renderToStaticMarkup(
      createElement(Fragment, null, createElement(Storyboard, { detail: data, busy: false })),
    );
    expect(stream).toContain(state === "GENERATING" ? "Queued" : "Not started");
    expect(storyboard).toContain(state === "GENERATING" ? "Pending" : "Not started");
    if (state !== "GENERATING") expect(stream).not.toContain("Queued");
    expect(stream).toContain("Generate narration");
    expect(stream).toContain("Completed");
  },
);
