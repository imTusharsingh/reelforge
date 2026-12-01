import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ProgressStream } from "./progress-stream";
import { detail } from "./timeline.fixture";

it.each(["PUBLISHED", "LEARNING"] as const)(
  "does not show a real upload for a dry-run Short in %s",
  (state) => {
    const run = detail();
    run.run.state = state;
    run.run.pauseReason = "PUBLISH_DRY_RUN";
    const html = renderToStaticMarkup(
      createElement(ProgressStream, { detail: run, connection: "Live" }),
    );
    expect(html).toContain('aria-current="step">Publish simulated (dry run)</li>');
    expect(html).not.toMatch(/>Published<|>Learning</);
  },
);
