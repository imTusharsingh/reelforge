import { test, expect, type Page } from "@playwright/test";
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
  await expect(cards).toHaveCount(10);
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

test("public homepage header stays sticky and turns to glass on scroll", async ({ page }) => {
  await page.goto("/");
  const header = page.getByRole("banner");
  await expect(header).not.toHaveAttribute("data-home-glass");
  await expect(header).toHaveCSS("position", "sticky");
  await expect(header).toHaveCSS("background-color", "rgb(20, 15, 22)");

  await header.getByRole("link", { name: "How it works" }).click();
  await expect(header).toHaveAttribute("data-home-glass");
  await expect(header).not.toHaveCSS("backdrop-filter", "none");
  expect((await header.boundingBox())!.y).toBe(0);
  const workflow = page.getByRole("heading", { name: "From first frame to final cut." });
  expect((await workflow.boundingBox())!.y).toBeGreaterThan((await header.boundingBox())!.height);

  await page.getByRole("link", { name: "Back to top", exact: false }).click();
  await expect(header).not.toHaveAttribute("data-home-glass");
});

test("public homepage furnace responds to keys, flames up, and can be tossed", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const mascot = page.getByRole("button", { name: "Furnace mascot" });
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
    await page.mouse.move(x - 140, y - 100, { steps: 2 });
    await page.mouse.up();
  }
  await expect(mascot).toHaveAttribute("data-mascot-motion", "thrown");
  expect((await mascot.boundingBox())!.x).toBeLessThan(bounds.x);
  await expect(mascot).toHaveAttribute("data-mascot-motion", "idle");
  await expect(mascot).toHaveAttribute("data-mascot-mood", "idle");
  expect((await mascot.boundingBox())!.x).toBeCloseTo(bounds.x);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await expect(mascot).toHaveAttribute("data-mascot-motion", "idle");
  await mascot.press("Space");
  await expect(mascot).toHaveAttribute("data-mascot-mood", "angry");
  await expect(mascot).toHaveAttribute("data-mascot-motion", "idle");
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
    await expect(page.getByRole("button", { name: "Furnace mascot" })).toHaveAttribute(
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
  await page.evaluate(() => scrollTo(0, 0));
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
  await page.evaluate(() => scrollTo(0, 320));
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
