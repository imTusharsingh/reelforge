import { expect, test } from "@playwright/test";

test("public homepage mascot blends new expressions without replacing its shell", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const mascot = page.getByRole("button", { name: "Furnace mascot", exact: true });
  const shell = mascot.locator("[data-furnace-shell]");
  await mascot.focus();
  await expect(shell).toHaveCSS("opacity", "1");
  await mascot.press("Enter");
  await expect(mascot).toHaveAttribute("data-mascot-mood", "angry");
  await expect(mascot.locator('[data-furnace-expression="angry"]')).toHaveCSS("opacity", "1");

  const transitions = await mascot.evaluate((mascot) => {
    const shell = mascot.querySelector("[data-furnace-shell]")!;
    return ["delighted", "curious", "sleepy"].map((mood) => {
      const from = mascot.querySelector(
        `[data-furnace-expression="${mascot.dataset.mascotMood}"]`,
      )!;
      const to = mascot.querySelector(`[data-furnace-expression="${mood}"]`)!;
      mascot.dataset.mascotMood = mood;
      const fades = [from, to].map((face) => {
        // Read style to flush the transition, then sample its actual halfway frame.
        const restingOpacity = Number(getComputedStyle(face).opacity);
        const animation = face.getAnimations()[0];
        if (!animation) return restingOpacity;
        animation.pause();
        animation.currentTime = 115;
        return Number(getComputedStyle(face).opacity);
      });
      const shellOpacity = getComputedStyle(shell).opacity;
      for (const face of [from, to]) {
        face.getAnimations()[0]?.finish();
      }
      return { fades, shellOpacity };
    });
  });

  expect(transitions).toEqual(
    Array.from({ length: 3 }, () => ({
      fades: [0.5, 0.5],
      shellOpacity: "1",
    })),
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(mascot.locator('[data-furnace-expression="neutral"]')).toHaveCSS(
    "transition-duration",
    "0s",
  );
});

test("public homepage mascot resumes roaming after a short expression break", async ({ page }) => {
  await page.clock.install();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript((): void => {
    Math.random = (): number => 0.2;
  });
  await page.goto("/");
  const mascot = page.getByRole("button", { name: "Furnace mascot", exact: true });
  await expect(mascot).toBeVisible();
  await page.clock.runFor(1_500);
  await expect(mascot).toHaveAttribute("data-mascot-motion", "walking");

  for (let i = 0; i < 72; i += 1) {
    if ((await mascot.getAttribute("data-mascot-motion")) === "idle") break;
    await page.clock.runFor(50);
  }
  await expect(mascot).toHaveAttribute("data-mascot-motion", "idle");
  const restingPosition = await mascot.boundingBox();
  await page.clock.runFor(1_200);
  await expect(mascot).toHaveAttribute("data-mascot-motion", "walking");
  expect(await mascot.boundingBox()).not.toEqual(restingPosition);
});

test("public homepage mascot settles from mid-stride without replaying its entrance", async ({
  page,
}) => {
  await page.clock.install();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript((): void => {
    Math.random = (): number => 0.2;
  });
  await page.goto("/");
  const mascot = page.getByRole("button", { name: "Furnace mascot", exact: true });
  await expect(mascot).toBeVisible();
  await page.clock.runFor(1_530);
  await expect(mascot).toHaveAttribute("data-mascot-motion", "walking");

  const result = await mascot.evaluate((mascot) => {
    const shell = mascot.querySelector("[data-furnace-shell]")!;
    const walking = getComputedStyle(shell).translate;
    const before = shell.getAnimations();
    window.dispatchEvent(new WheelEvent("wheel"));
    const after = getComputedStyle(shell);
    const stopped = after.translate;

    const animations = shell.getAnimations();
    const settle = animations.find(
      (animation) =>
        animation instanceof CSSTransition && animation.transitionProperty === "translate",
    );
    settle?.finish();
    return {
      walking,
      stopped,
      settled: getComputedStyle(shell).translate,
      entranceReplayed: animations.some(
        (animation) => animation instanceof CSSAnimation && !before.includes(animation),
      ),
      idle: mascot.dataset.mascotMotion,
    };
  });

  expect(result.walking).not.toBe("0px");
  expect(result.stopped).toBe(result.walking);
  expect(result.settled).toBe("0px");
  expect(result.entranceReplayed).toBe(false);
  expect(result.idle).toBe("idle");
});
