import { test, expect, type Page, type Locator } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

test("public hero previews a Short on mobile and desktop", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Make ideas move." })).toBeVisible();
  await checkPublicMark(page, "light");
  const studio = page.getByRole("figure", { name: "Interactive Short editor demo" });
  await expect(studio).toBeVisible();
  const frame = studio.locator("[data-scene]");
  const final = studio.getByRole("button", { name: "Final cut", exact: true });
  await final.click();
  await expect(final).toHaveAttribute("aria-pressed", "true");
  await expect(frame).toHaveAttribute("data-scene", "final");
  await page.getByRole("button", { name: "Explore the demo" }).click();
  await expect(studio.getByRole("button", { name: "Pause demo" })).toBeVisible();
  await expect(frame).toHaveAttribute("data-scene", "hook");
  await expect(frame).toHaveAttribute("data-scene", "story");
  await studio.getByRole("button", { name: "Pause demo" }).click();
  await expect(frame).toHaveAttribute("data-playing", "false");
  await frame.hover();
  await expect(studio).toHaveAttribute("style", /--look-x:/);
  await page.getByRole("heading", { name: "Make ideas move." }).hover();
  await expect(studio).not.toHaveAttribute("style", /--look-x:/);
  await checkEmberMotion(page);
  await frame.hover();
  await expect(studio).not.toHaveAttribute("style", /--look-x:/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
  expect(
    (await page.locator("section[aria-labelledby=public-home-heading]").boundingBox())!.height,
  ).toBeGreaterThanOrEqual(page.viewportSize()!.height);
  await page.getByRole("link", { name: "FAQ", exact: true }).click();
  const question = page.getByText("Can I try ReelFurnace without API keys?", { exact: true });
  await question.click();
  await expect(
    page.getByText("The homepage demo is a sample edit", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Set the budget. Keep the final say." }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Set up your studio" })).toHaveAttribute(
    "href",
    "/create-account",
  );
  await page.emulateMedia({ colorScheme: "dark" });
  await checkPublicMark(page, "dark");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test("public homepage types its headline without shifting or changing its accessible name", async ({
  page,
}) => {
  await page.clock.install();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const headline = page.getByRole("heading", { name: "Make ideas move." });
  const word = headline.locator("[data-headline-word]");
  await expect(word).toHaveText("move.");
  const width = (await headline.boundingBox())!.width;
  await page.clock.runFor(1900);
  await expect(word).toHaveText("speak.");
  await page.clock.runFor(1970);
  await expect(word).toHaveText("shine.");
  expect((await headline.boundingBox())!.width).toBe(width);
  await page.clock.runFor(1900);
  await expect(word).toHaveText("move.");
  await page.clock.runFor(1940);
  await expect(word).toHaveText("speak.");
  await page.getByRole("button", { name: "Pause headline animation" }).click();
  await page.clock.runFor(2500);
  await expect(word).toHaveText("move.");
  await page.getByRole("button", { name: "Play headline animation" }).click();
  await page.clock.runFor(1850);
  await expect(word).toHaveText("speak.");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await page.clock.runFor(2000);
  await expect(headline).toBeVisible();
  await expect(word).toBeHidden();
  await expect(word).toHaveText("move.");
});

test("public homepage cards tilt only for mouse motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const cards = page.locator("[data-home-card]");
  await expect(cards).toHaveCount(6);
  for (const card of await cards.all()) {
    await card.hover();
    await expect(card).toHaveAttribute("style", /--card-scale: 1.025/);
  }

  const card = cards.first();
  const surface = card.locator("div").first();
  await card.hover({ position: { x: 12, y: 12 } });
  await expect(card).toHaveAttribute("style", /--card-y: [1-9]/);
  await card.hover({ position: { x: (await card.boundingBox())!.width - 12, y: 12 } });
  await expect(card).toHaveAttribute("style", /--card-y: -[1-9]/);
  await expect(surface).not.toHaveCSS("transform", "none");
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBe(page.viewportSize()!.width);

  await page.mouse.move(0, 0);
  await expect(card).not.toHaveAttribute("style", /--card-scale/);
  await expect(surface).toHaveCSS("transform", "none");
  await card.dispatchEvent("pointermove", { pointerType: "touch", clientX: 35, clientY: 50 });
  await expect(card).not.toHaveAttribute("style", /--card-scale/);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await card.hover();
  await expect(card).not.toHaveAttribute("style", /--card-scale/);
  await expect(surface).toHaveCSS("transform", "none");
});

test("public homepage examples load three independent edits and show the export", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const preview = page.getByRole("figure", { name: "Interactive Short editor demo" });
  const frame = preview.locator("[data-scene]");
  await expect(preview).toHaveAttribute("data-example", "story");
  await expect(page.locator("figcaption").filter({ hasText: "Vertical MP4" })).toBeVisible();

  const samples = {
    explain: "Where do shadows go?",
    series: "One-minute desk reset",
    story: "The long way",
  };

  for (const [key, title] of Object.entries(samples)) {
    await preview.getByRole("button", { name: "Final cut", exact: true }).click();
    await expect(frame).toHaveAttribute("data-scene", "final");
    const sample = page.locator(`[data-example-choice="${key}"]`);
    await sample.press("Enter");
    await expect(preview).toHaveAttribute("data-example", key);
    await expect(preview.locator("[data-storyboard-title]")).toHaveText(title);
    await expect(frame).toHaveAttribute("data-scene", "hook");
    await expect(frame).toHaveAttribute("data-playing", "false");
    await expect(sample).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#public-demo-heading")).toBeFocused();
  }
});

test("public homepage workflow follows scrolling and respects reduced motion", async ({ page }) => {
  await page.goto("/");
  const workflow = page.locator("#workflow");
  await page.getByRole("link", { name: "How it works" }).click();
  await expect
    .poll(() =>
      workflow.evaluate((node) =>
        Math.abs(
          node.getBoundingClientRect().top -
            parseFloat(getComputedStyle(node).scrollMarginBlockStart),
        ),
      ),
    )
    .toBeLessThan(3);
  await expect(workflow.locator("[data-workflow-step]")).toHaveCount(4);
  await expect(workflow.locator("[data-workflow-step='brief']")).toHaveAttribute(
    "data-workflow-active",
  );
  await expect(workflow.locator("[data-workflow-playhead]")).toBeVisible();
  await page.evaluate(() => scrollBy({ top: 220, behavior: "instant" }));
  await expect(workflow.locator("[data-workflow-active]")).not.toHaveAttribute(
    "data-workflow-step",
    "brief",
  );

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(workflow.locator("[data-workflow-playhead]")).toBeHidden();
  await expect(workflow.locator("[data-workflow-step]")).toHaveCount(4);
});

test("public homepage header stays sticky and turns to glass on scroll", async ({ page }) => {
  await page.goto("/");
  const header = page.getByRole("banner");
  await expect(header).not.toHaveAttribute("data-home-glass");
  await expect(header).toHaveCSS("position", "sticky");
  await expect(header).toHaveCSS("background-color", "rgb(20, 15, 22)");
  await expect(page.locator("html")).toHaveCSS("scroll-behavior", "smooth");

  await header.getByRole("link", { name: "How it works" }).click();
  await expect(header).toHaveAttribute("data-home-glass");
  await expect(header).not.toHaveCSS("backdrop-filter", "none");
  expect((await header.boundingBox())!.y).toBe(0);
  const workflow = page.getByRole("heading", { name: "From first frame to final cut." });
  await expect
    .poll(async () => {
      const top = (await workflow.boundingBox())!.y;
      const headerHeight = (await header.boundingBox())!.height;
      return top > headerHeight && top < headerHeight + 180;
    })
    .toBe(true);

  await page.getByRole("link", { name: "Back to top", exact: false }).click();
  await expect(header).not.toHaveAttribute("data-home-glass");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator("html")).toHaveCSS("scroll-behavior", "auto");
});

test("public homepage furnace responds to keys, flames up, and can be tossed", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const mascot = page.getByRole("button", { name: "Furnace mascot", exact: true });
  await mascot.scrollIntoViewIfNeeded();
  await mascot.focus();
  await mascot.press("Enter");
  await expect(mascot).toHaveAttribute("data-mascot-mood", "angry");
  const bounds = (await mascot.boundingBox())!;
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  if (page.viewportSize()!.width < 500) {
    await tossWithTouch(page, x, y);
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 45, y - 55, { steps: 3 });
    await expect(mascot).toHaveAttribute("data-mascot-motion", "dragging");
    await expect(mascot).toHaveAttribute("data-mascot-mood", "angry");
    await page.mouse.move(x - 140, y - 100, { steps: 2 });
    await page.mouse.up();
  }
  await expect(mascot).toHaveAttribute("data-mascot-motion", "thrown");
  expect((await mascot.boundingBox())!.x).toBeLessThan(bounds.x);
  await expect(mascot).toHaveAttribute("data-mascot-motion", "idle");
  await expect(mascot).toHaveAttribute("data-mascot-mood", "angry");
  await expect(mascot).toHaveAttribute("data-mascot-burst");
  const peak = mascot.locator("[data-furnace-flame]");
  const burst = mascot.locator("[data-furnace-burst]");
  const shots = burst.locator("[data-furnace-projectile]");
  const fired = burst.locator("[data-volley-fired]");
  await expect(shots).toHaveCount(5);
  await expect(burst).toHaveCSS("pointer-events", "none");
  await expect(mascot.locator("[data-held-ember]")).toHaveCount(1);
  await expect(shots.first()).toHaveAttribute("data-volley-fired");
  await expect(peak).toHaveCSS("scale", "1.55 1.78");
  if (page.viewportSize()!.width >= 500) {
    await checkFireballHit(page, mascot, shots);
  }
  await expect(fired).toHaveCount(5);
  await expect(mascot).not.toHaveAttribute("data-mascot-burst");
  await expect(fired).toHaveCount(0);
  await expect(mascot.locator("..")).not.toHaveAttribute("data-furnace-cursor-lit");

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await expect(mascot).toHaveAttribute("data-mascot-motion", "idle");
  await mascot.press("Space");
  await expect(mascot).toHaveAttribute("data-mascot-mood", "angry");
  await expect(mascot).toHaveAttribute("data-mascot-motion", "idle");
  await expect(burst).toHaveCSS("display", "none");
});

async function checkFireballHit(page: Page, mascot: Locator, shots: Locator): Promise<void> {
  const stage = mascot.locator("..");
  const firstAim = await shots.first().getAttribute("transform");
  const landing = (await mascot.boundingBox())!;
  const x = Math.round(
    Math.min(page.viewportSize()!.width - 24, landing.x + landing.width / 2 + 170),
  );
  const y = Math.round(landing.y - 70);
  await page.mouse.move(x, y);
  await expect(stage).toHaveAttribute("data-furnace-cursor-lit");
  const fire = stage.locator("[data-furnace-cursor-fire]");
  await expect(fire).toHaveCSS("pointer-events", "none");
  await expect(shots.last()).toHaveAttribute("data-volley-fired");
  await expect(shots.first()).toHaveAttribute("transform", firstAim!);
  await expect(shots.last()).not.toHaveAttribute("transform", firstAim!);
  await page.mouse.move(x - 25, y - 30);
  await expect(stage).toHaveCSS("--cursor-fire-x", `${x - 25}px`);
}

test("public homepage mascot stays in view and remembers the header toggle", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const header = page.getByRole("banner");
  const mascot = page.locator("[data-furnace-mascot]");
  const stage = mascot.locator("..");
  await expect(mascot).toBeVisible();
  await expect(stage).toHaveCSS("position", "fixed");
  await expect(mascot.locator("[data-furnace-window]")).toHaveCount(1);
  expect(Math.round((await mascot.boundingBox())!.width)).toBe(
    page.viewportSize()!.width < 500 ? 76 : 113,
  );
  await header.getByRole("link", { name: "FAQ" }).click();
  await expect(page).toHaveURL(/#questions$/);
  const bounds = (await mascot.boundingBox())!;
  expect(bounds.y).toBeGreaterThan(0);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(page.viewportSize()!.height);

  await header.getByRole("button", { name: "Hide furnace mascot" }).click();
  await expect(stage).toHaveAttribute("data-powered", "false");
  const glow = stage.locator("[data-furnace-power-glow]");
  await expect(glow).toHaveCSS("animation-name", /furnace-ember-cool/);
  await expect(mascot.locator("[data-furnace-shell]")).toHaveCSS(
    "animation-name",
    /furnace-hide-shell/,
  );

  await expect(stage).toHaveCSS("transition-delay", "1s");
  await expect(mascot).toBeHidden();
  await page.reload();
  await expect(header.getByRole("button", { name: "Show furnace mascot" })).toBeVisible();
  await expect(mascot).toBeHidden();

  await header.getByRole("button", { name: "Show furnace mascot" }).click();
  await expect(stage).toHaveAttribute("data-powered", "true");
  await expect(glow).toHaveCSS("animation-name", /furnace-bloom/);
  const shell = mascot.locator("[data-furnace-shell]");
  const flame = mascot.locator("[data-furnace-flame]");
  await expect(shell).toHaveCSS("animation-duration", "0.43s");
  await expect(flame).toHaveCSS("animation-delay", "0.43s");
  await expect(mascot).toBeVisible();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(glow).toHaveCSS("animation-name", "none");

  if (page.viewportSize()!.width < 500) {
    await page.setViewportSize({ width: 320, height: 700 });
    await expect(header.getByRole("link", { name: "Sign in" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  }
});

test("public homepage furnace explores above the bottom rail", async ({ page }) => {
  await page.clock.install();
  await page.addInitScript((): void => {
    Math.random = (): number => 0.2;
  });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const mascot = page.getByRole("button", { name: "Furnace mascot", exact: true });
  await expect(mascot).toBeVisible();
  const floor = (await mascot.boundingBox())!.y;
  await page.clock.runFor(2200);
  expect((await mascot.boundingBox())!.y).toBeLessThan(floor - 20);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(mascot).toHaveAttribute("data-mascot-motion", "idle");
  const settled = (await mascot.boundingBox())!.y;
  await page.clock.runFor(5000);
  expect((await mascot.boundingBox())!.y).toBe(settled);
});

test("public homepage furnace sometimes releases a small decorative fireball", async ({ page }) => {
  await page.addInitScript((): void => {
    Math.random = (): number => 0.95;
  });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const mascot = page.getByRole("button", { name: "Furnace mascot", exact: true });
  await expect(mascot.locator("[data-furnace-art]")).toHaveAttribute("data-furnace-art", "enamel");
  const fireball = mascot.locator("[data-furnace-fireball]");
  await expect(mascot).toHaveAttribute("data-mascot-volley", "left");
  await expect(fireball).toHaveCSS("animation-name", /furnace-fireball/);
  await expect(fireball).toHaveCSS("pointer-events", "none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(mascot).not.toHaveAttribute("data-mascot-volley");
  await expect(fireball).toHaveCSS("animation-name", "none");
});

async function tossWithTouch(page: Page, x: number, y: number): Promise<void> {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    await session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x - 38, y: y - 36 }],
    });
    await expect(page.getByRole("button", { name: "Furnace mascot", exact: true })).toHaveAttribute(
      "data-mascot-motion",
      "dragging",
    );
    await session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x - 90, y: y - 59 }],
    });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await session.detach();
  }
}

async function checkEmberMotion(page: Page): Promise<void> {
  const field = page.locator("[data-ember-field]");
  const orbit = field.locator("[data-ember-orbit]");
  await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
  const hero = field.locator("..");
  const bounds = (await hero.boundingBox())!;
  expect(Math.abs(bounds.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(bounds.width - page.viewportSize()!.width)).toBeLessThanOrEqual(1);
  const title = (await hero.getByRole("heading", { level: 1 }).boundingBox())!;
  expect(Math.abs(title.x + title.width / 2 - bounds.width / 2)).toBeLessThanOrEqual(2);
  await page.mouse.move(bounds.width * 0.8, Math.min(bounds.y + 120, 200));
  await expect
    .poll(() =>
      field.evaluate((node) => (node as HTMLElement).style.getPropertyValue("--heat-opacity")),
    )
    .toBe("1");
  const before = await orbit.evaluate((node) => getComputedStyle(node).transform);
  await page.evaluate(() => scrollTo({ top: 320, behavior: "instant" }));
  await expect
    .poll(() => orbit.evaluate((node) => getComputedStyle(node).transform))
    .not.toBe(before);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect
    .poll(() =>
      field.evaluate((node) => (node as HTMLElement).style.getPropertyValue("--ember-scroll")),
    )
    .toBe("0px");
}

async function checkPublicMark(page: Page, mode: "light" | "dark"): Promise<void> {
  const brand = page.getByRole("banner").getByRole("img", { name: "ReelFurnace", exact: true });
  const mark = "/brand/reelfurnace-mark.svg";
  await expect(brand.locator("img")).toHaveAttribute("src", mark);
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", mark);
  expect((await page.request.get(mark)).ok()).toBe(true);
  await expect(page.locator("html")).toHaveAttribute("data-palette", "forge");
  await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
}
