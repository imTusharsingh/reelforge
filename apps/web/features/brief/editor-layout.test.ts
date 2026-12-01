// @vitest-environment jsdom
import { createElement } from "react";
import { expect, it } from "vitest";
import { BriefEditor } from "./editor";
import { channelId } from "./setup.fixture";
import { change, container, render, stub, submit } from "./screens-harness.fixture";

it("wraps a long channel topic and keeps one draft across Brief sections", async () => {
  const topic = "What if the world changed? ".repeat(11).trim();
  stub.versions[0] = { ...stub.versions[0]!, topic };
  await render(createElement(BriefEditor, { channelId }));
  expect(container.querySelector<HTMLTextAreaElement>("textarea#brief-topic")?.value).toBe(topic);
  const draft = `${topic} Use real examples.`;
  await change("#brief-topic", draft);
  const jump = Array.from(container.querySelectorAll<HTMLButtonElement>("nav button")).find(
    (button) => button.textContent === "Schedule and budget",
  )!;
  jump.click();
  expect(document.activeElement?.id).toBe("brief-section-schedule");
  await change("#local-time", "17:00");
  expect(container.textContent).toContain("Unsaved changes");
  await submit();
  expect(stub.versions[0]).toMatchObject({ topic: draft, cadence: { localTime: "17:00" } });
  expect(container.textContent).toContain("Saved version 2");
});
