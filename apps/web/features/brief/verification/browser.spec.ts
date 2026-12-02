import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { capability } from "../setup.fixture";
import { reviewAndSchedule } from "./review-and-schedule";
async function accessible(page: Page): Promise<void> {
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
}
async function register(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page).toHaveTitle("ReelFurnace");
  await expect(
    page.getByRole("banner").getByRole("img", { name: "ReelFurnace", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Make ideas move." })).toBeVisible();
  await accessible(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Back to ReelFurnace" }).click();
  await page.getByRole("link", { name: "Create an account", exact: true }).click();
  await expect(page).toHaveURL(/\/create-account$/);
  await page.getByLabel("Display name").fill("V7 creator");
  await page.getByLabel("Email address").fill(`v7-${crypto.randomUUID()}@example.com`);
  await page.getByLabel("Password", { exact: true }).fill("V7-test-password-2026");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Create a Channel Brief" })).toBeVisible();
}
test("sign-up, queued run, approval, schedule and accessible settings", async ({ page }) => {
  let workspaceId = "",
    channelId = "",
    runCalls = 0;
  page.on("response", (response) => {
    if (response.status() !== 202 || !response.url().endsWith("/api/v1/runs")) return;
    const body = response.request().postDataJSON() as { workspaceId: string };
    workspaceId = body.workspaceId;
    runCalls++;
  });
  page.on("response", (response) => {
    if (response.request().method() !== "POST" || !response.url().endsWith("/briefs")) return;
    channelId = response.url().split("/").at(-2) ?? "";
  });
  await page.route("**/api/v1/workspaces/*/providers/health", (route) =>
    route.fulfill({ json: [{ ...capability, workspaceId }] }),
  );
  await completeFirstSetup(page);
  expect(runCalls).toBe(0);
  await configureGemini(page);
  await page.goto("/");
  await page.getByRole("button", { name: "New Short", exact: true }).click();
  const queued = page.waitForResponse(
    (response) => response.status() === 202 && new URL(response.url()).pathname === "/api/v1/runs",
  );
  await page.getByRole("button", { name: "Queue Short", exact: true }).click();
  const { id: runId } = (await (await queued).json()) as { id: string };
  await expect(page.getByRole("heading", { name: "Creator studio" })).toBeVisible();
  expect(runCalls).toBe(1);
  await page.goto(`/channels/${channelId}`);
  await page.getByRole("link", { name: "Open Channel Brief" }).click();
  await expect(page.getByRole("heading", { name: "Channel Brief", exact: true })).toBeVisible();
  await expect(page.locator('option[value="L3"]')).toBeDisabled();
  await accessible(page);
  await checkBriefLayout(page);
  await page.getByRole("button", { name: "Save new version" }).click();
  await expect(page.getByText("Channel brief saved.")).toBeVisible();
  await reviewAndSchedule(page, { workspaceId, channelId, runId }, accessible);
  await settings(page);
});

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
  await accessible(page);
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
  await page.clock.runFor(1400);
  await expect(word).toHaveText("speak.");
  await page.clock.runFor(1400);
  await expect(word).toHaveText("shine.");
  expect((await headline.boundingBox())!.width).toBe(width);
  await page.clock.runFor(2200);
  await expect(word).toHaveText("move.");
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

async function completeFirstSetup(page: Page): Promise<void> {
  await register(page);
  await accessible(page);
  expect(await page.locator("form input,form select").count()).toBe(4);
  await page.getByLabel("Channel name").fill("ReelForge Testing");
  await page.getByLabel("Niche or topic").fill("Science explainers");
  await page.getByLabel("Audience", { exact: true }).fill("Curious adults");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Narrator voice").selectOption("Puck");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Channel name: ReelForge Testing", { exact: true })).toBeVisible();
  await expect(page.getByText("Niche or topic: Science explainers", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create channel and start first Short" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Create channel", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Optional: Connect AI providers" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Google Gemini" })).toBeVisible();
  await expect(page.getByRole("region", { name: "xAI", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await enterStudio(page);
  await page.getByRole("button", { name: "Skip tour" }).click();
  await page.getByRole("button", { name: /Switch workspace:/ }).click();
  await expect(page.getByRole("heading", { name: "Choose your workspace" })).toBeVisible();
  await page.getByRole("button", { name: "ReelForge Testing", exact: true }).click();
  await enterStudio(page);
}

test("fresh workspace switching and responsive sidebar", async ({ page }) => {
  await completeFirstSetup(page);
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Provider keys" })).toBeVisible();
  await checkSidebar(page);
});

async function enterStudio(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { name: "Creator studio" })).toBeVisible();
  await expect(page).toHaveURL("/");
}

async function checkBriefLayout(page: Page): Promise<void> {
  const topic = page.locator("textarea#brief-topic");
  const expandedTopic = "Space exploration for curious viewers. ".repeat(7).trim();
  await topic.fill(expandedTopic);
  await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Schedule and budget", exact: true }).click();
  await expect(page.locator("#brief-section-schedule")).toBeFocused();
  await expect(topic).toHaveValue(expandedTopic);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
}

async function settings(page: Page): Promise<void> {
  await page.goto("/account");
  await expect(
    page.getByRole("heading", { name: "Profile and security", exact: true }),
  ).toBeVisible();
  await page.goto("/channels");
  await expect(page.getByRole("heading", { name: "Channels", exact: true })).toBeVisible();
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Provider keys" })).toBeVisible();
  const models = page.getByRole("region", { name: "Provider models" });
  await expect(models.getByRole("combobox")).toHaveCount(6);
  await expect(models.getByRole("button", { name: "Save models" })).toBeDisabled();
  await accessible(page);
  await page.getByRole("link", { name: "View model capabilities and rates" }).click();
  const catalog = page.getByRole("region", { name: "Model capabilities and rates" });
  await expect(
    catalog.getByRole("heading", { name: capability.modelId, exact: true }),
  ).toBeVisible();
  await expect(catalog.getByText("$0.069504", { exact: true })).toBeVisible();
  await expect(
    catalog.getByText(/does not test credentials or check live provider status/),
  ).toBeVisible();
  expect(
    await catalog.evaluate((panel) => panel.scrollWidth - panel.clientWidth),
  ).toBeLessThanOrEqual(1);
  await accessible(page);
  await checkSidebar(page);
}

async function configureGemini(page: Page): Promise<void> {
  const inertKey = "AIza" + "aB1".repeat(12);
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Provider keys" })).toBeVisible();
  const gemini = page.getByRole("region", { name: "Google Gemini" });
  const input = gemini.getByLabel("New Google Gemini API key");
  await input.fill(inertKey);
  await gemini.getByRole("button", { name: "Save key", exact: true }).click();
  await expect(input).toHaveValue("");
  await expect(page.getByText("Configured", { exact: true })).toBeVisible();
  expect(await page.content()).not.toContain(inertKey);
  const replacement = gemini.getByLabel("Replacement Google Gemini API key");
  await expect(replacement).toHaveAttribute("placeholder", /Saved key/);
  const draft = "AIza" + "bC2".repeat(12);
  await replacement.fill(draft);
  await gemini.getByRole("button", { name: "Show key", exact: true }).click();
  await expect(replacement).toHaveAttribute("type", "text");
  await gemini.getByRole("button", { name: "Hide key", exact: true }).click();
  await expect(replacement).toHaveAttribute("type", "password");
  await gemini.getByRole("button", { name: "Save key", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "Replace the Google Gemini API key?" });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Confirm replacement" }).click();
  await expect(confirmation).not.toBeVisible();
  await expect(replacement).toHaveValue("");
  await expect(replacement).toHaveAttribute("placeholder", /Saved key/);
}

async function checkSidebar(page: Page): Promise<void> {
  if (page.viewportSize()!.width <= 820) {
    const sidebar = page.locator("aside.rf-sidebar");
    const settings = sidebar.getByRole("link", { name: "Settings" });
    const toggle = sidebar.locator(".rf-sidebar-toggle");
    const content = page.locator("#main-content");
    const main = (await content.boundingBox())!;
    await expect(sidebar).toHaveCSS("width", "56px");
    await expect(settings).toBeVisible();
    await expect(settings.locator(".rf-nav-label")).toBeHidden();
    await expect(toggle).toHaveAccessibleName("Expand sidebar");
    const button = (await toggle.boundingBox())!;
    expect(button.y + button.height).toBeGreaterThan(page.viewportSize()!.height - 20);
    await toggle.click();
    await expect(sidebar).toHaveCSS("width", "232px");
    await expect(settings.locator(".rf-nav-label")).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Studio navigation" })).toHaveCount(0);
    expect((await content.boundingBox())!.x).toBe(main.x);
    expect((await content.boundingBox())!.width).toBe(main.width);
    expect((await sidebar.boundingBox())!.x).toBe(0);
    await page.keyboard.press("Escape");
    await expect(sidebar).toHaveCSS("width", "56px");
    await expect(toggle).toBeFocused();
    await toggle.click();
    await expect(sidebar).toHaveCSS("width", "232px");
    await page.mouse.click(page.viewportSize()!.width - 10, 120);
    await expect(sidebar).toHaveCSS("width", "56px");
    await toggle.click();
    await sidebar.getByRole("link", { name: "Schedule" }).click();
    await expect(page.getByRole("heading", { name: "Publishing schedule" })).toBeVisible();
    await expect(sidebar).toHaveCSS("width", "56px");
    await accessible(page);
    return;
  }

  const nav = page.getByRole("navigation", { name: "Studio navigation" });
  const schedule = nav.getByRole("link", { name: "Schedule" });
  const sidebar = page.locator("aside.rf-sidebar");
  await expect(sidebar.getByText("Workspace", { exact: true })).toHaveCount(0);
  const expandedTop = (await schedule.boundingBox())!.y;
  const collapse = sidebar.getByRole("button", { name: "Collapse sidebar" });
  expect((await collapse.boundingBox())!.y).toBeGreaterThan(expandedTop);
  await collapse.click();
  await expect(sidebar.locator(".rf-sidebar-toggle-label")).toBeHidden();
  expect((await schedule.boundingBox())!.y).toBe(expandedTop);
  await expect(page.locator(".rf-sidebar")).toHaveCSS("width", "72px");
  await expect(schedule.locator(".rf-nav-label")).toBeHidden();
  await schedule.hover();
  await expect(schedule.locator(".rf-nav-label")).toBeVisible();
  await schedule.click();
  await expect(page.getByRole("heading", { name: "Publishing schedule" })).toBeVisible();
  await expect(schedule).toHaveAttribute("aria-current", "page");
  await page.reload();
  const expand = sidebar.getByRole("button", { name: "Expand sidebar" });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".rf-sidebar")).toHaveCSS("width", "72px");
  await accessible(page);
  await expand.click();
  await expect(page.locator(".rf-sidebar")).toHaveCSS("width", "232px");
}
