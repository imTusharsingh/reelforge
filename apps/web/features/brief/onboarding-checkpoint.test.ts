// @vitest-environment jsdom
import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { Onboarding } from "./onboarding";
import { workspaceId } from "./setup.fixture";
import {
  change,
  container,
  render,
  stub,
  submit,
  submitOnboardingConfirm,
} from "./screens-harness.fixture";
it("never sends a paid retry when create-only uncovers a saved queue attempt", async () => {
  const workspace = { id: workspaceId, name: "Science", role: "OWNER" as const };
  stub.failRun = true;
  await render(createElement(Onboarding, { workspace }));
  await submitOnboardingConfirm();
  expect(stub.calls.filter(({ path }) => path.endsWith("/runs"))).toHaveLength(1);
  await render(null);
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => {
    throw new Error("Temporary storage read failure");
  });
  try {
    await render(createElement(Onboarding, { workspace }));
    const create = container.querySelector<HTMLButtonElement>('button[type="submit"]:not([value])');
    expect(create).not.toBeNull();
    await act(async () => create!.click());
    expect(container.textContent).toContain("An earlier first Short submission is saved");
    expect(stub.calls.filter(({ path }) => path.endsWith("/runs"))).toHaveLength(1);
    expect(container.querySelector('button[value="queue"]')?.textContent).toBe("Retry first Short");
    stub.failRun = false;
    await submit();
    const attempts = stub.calls.filter(({ path }) => path.endsWith("/runs"));
    expect(attempts).toHaveLength(2);
  } finally {
    read.mockRestore();
  }
});
it("restores create-only success from the saved Brief even if no final checkpoint exists", async () => {
  const workspace = { id: workspaceId, name: "Science", role: "OWNER" as const };
  await render(createElement(Onboarding, { workspace }));
  await change("#setup-channel-name", "ReelForge Testing");
  await change("#setup-niche", "Science");
  await change("#setup-audience", "Adults");
  await submit();
  await submit();
  const original = Storage.prototype.setItem;
  let briefWrites = 0;
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    const saved = JSON.parse(value) as Record<string, unknown>;
    if (key.startsWith("rf:onboarding:") && saved.brief) {
      if (++briefWrites > 1) throw new Error("Final checkpoint write failed");
      // Also simulate old tabs which saved the Brief immediately before the completion flag.
      delete saved.completed;
      return original.call(this, key, JSON.stringify(saved));
    }
    return original.call(this, key, value);
  });
  try {
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[type="submit"]:not([value])')!.click(),
    );
    expect(container.textContent).toContain("channel and Brief are saved");
    expect(briefWrites).toBe(1);
    await render(null);
    await render(createElement(Onboarding, { workspace }));
    expect(container.textContent).toContain("channel and Brief are saved");
    expect(stub.calls.filter(({ path }) => path.endsWith("/runs"))).toHaveLength(0);
  } finally {
    write.mockRestore();
  }
});

it("lets a new workspace save the channel without making a paid request", async () => {
  await render(createElement(Onboarding, {}));
  await change("#setup-channel-name", "ReelForge Testing");
  await change("#setup-niche", "Science");
  await change("#setup-audience", "Adults");
  await submit();
  await submit();
  expect(container.textContent).toContain(
    "Create your channel first. You can add keys in the next step",
  );
  expect(container.querySelector<HTMLButtonElement>('button[value="queue"]')?.disabled).toBe(true);
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[type="submit"]:not([value])')!.click(),
  );
  expect(container.textContent).toContain("channel and Brief are saved");
  expect(stub.calls.filter(({ path }) => path.endsWith("/runs"))).toHaveLength(0);
});

it("allows first-time owners to save either key or leave without queueing a Short", async () => {
  const complete = vi.fn();
  stub.keys.gemini = false;
  await render(createElement(Onboarding, { onComplete: complete }));
  await change("#setup-channel-name", "ReelForge Testing");
  await change("#setup-niche", "Science");
  await change("#setup-audience", "Adults");
  await submit();
  await submit();
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[type="submit"]:not([value])')!.click(),
  );
  expect(complete).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Optional: Connect AI providers");
  await render(null);
  await render(createElement(Onboarding, { onComplete: complete }));
  expect(container.textContent).toContain("Optional: Connect AI providers");
  expect(
    stub.calls.filter(({ method, path }) => method === "POST" && path.endsWith("/channels")),
  ).toHaveLength(1);

  expect(
    [...container.querySelectorAll("button")].some(
      (button) => button.textContent === "Skip for now",
    ),
  ).toBe(true);

  const entered = "fixture-only-" + crypto.randomUUID();
  await change("#key-gemini", entered);
  await submit('section[aria-labelledby="provider-gemini"] form');
  expect(stub.calls).toContainEqual({
    path: `/api/v1/workspaces/${workspaceId}/providers/gemini/key`,
    method: "PUT",
  });
  expect(container.querySelector<HTMLInputElement>("#key-gemini")?.value === "").toBe(true);
  const badge = container.querySelector(
    'section[aria-labelledby="provider-gemini"] [role="status"]',
  );
  const suffix = entered.slice(-4);
  expect(badge?.textContent === `Configured ••••${suffix} key ending in ${suffix}`).toBe(true);
  expect(container.innerHTML.includes(entered)).toBe(false);
  expect(JSON.stringify(history.state).includes(entered)).toBe(false);
  expect(JSON.stringify(sessionStorage).includes(entered)).toBe(false);

  const continueButton = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Continue to Studio",
  );
  await act(async () => continueButton!.click());
  expect(complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: workspaceId }));
  expect(stub.calls.filter(({ path }) => path.endsWith("/runs"))).toHaveLength(0);
});
