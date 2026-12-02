import { expect, test } from "@playwright/test";

test("public homepage mascot stays visible and still while scrolling over a FAQ control", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const mascot = page.getByRole("button", { name: "Furnace mascot", exact: true });
  await expect(mascot).toBeVisible();
  const parked = (await mascot.boundingBox())!;
  const question = page.locator("#questions summary").first();
  await question.evaluate(
    (node, target) => {
      const box = node.getBoundingClientRect();
      window.scrollBy({ top: box.y + box.height / 2 - target, behavior: "instant" });
    },
    parked.y + parked.height / 2,
  );

  await expect(mascot).toHaveAttribute("data-mascot-covered");
  await expect(mascot).toBeVisible();
  await expect(mascot).toHaveCSS("pointer-events", "none");
  expect(await mascot.boundingBox()).toEqual(parked);

  const row = (await question.boundingBox())!;
  const x = (Math.max(row.x, parked.x) + Math.min(row.x + row.width, parked.x + parked.width)) / 2;
  const y = row.y + row.height / 2;
  await page.mouse.click(x, y);
  await expect(question.locator("..")).toHaveAttribute("open");
  expect(await mascot.boundingBox()).toEqual(parked);
});

test("public homepage mascot pauses ambient walking during a scroll gesture", async ({ page }) => {
  await page.clock.install();
  await page.addInitScript((): void => {
    Math.random = (): number => 0.2;
  });
  await page.goto("/");
  const mascot = page.getByRole("button", { name: "Furnace mascot", exact: true });
  await expect(mascot).toBeVisible();
  await page.clock.runFor(1480);
  await expect(mascot).toHaveAttribute("data-mascot-motion", "walking");
  await page.evaluate(() => scrollBy({ top: 96, behavior: "instant" }));
  await page.clock.runFor(100);
  await expect(mascot).toHaveAttribute("data-mascot-motion", "idle");
  const stopped = await mascot.boundingBox();
  await page.evaluate(() => scrollBy({ top: 96, behavior: "instant" }));
  await page.clock.runFor(400);
  expect(await mascot.boundingBox()).toEqual(stopped);
});
