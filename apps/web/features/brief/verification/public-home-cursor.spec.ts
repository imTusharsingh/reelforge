import { expect, test } from "@playwright/test";

test("public homepage uses the ember cursor for a mouse and honors forced colors", async ({
  page,
}) => {
  await page.goto("/");
  const hero = page.getByRole("heading", { name: "Make ideas move." });
  const action = page.getByRole("button", { name: "Explore the demo" });
  const mascot = page.getByRole("button", { name: "Furnace mascot", exact: true });
  const finePointer = await page.evaluate(() => matchMedia("(pointer: fine)").matches);

  if (finePointer) {
    await expect(hero).toHaveCSS("cursor", /data:image\/svg\+xml.*10 10, auto/);
    await expect(action).toHaveCSS("cursor", /data:image\/svg\+xml.*12 12, pointer/);
  } else {
    await expect(hero).not.toHaveCSS("cursor", /data:image/);
    await expect(action).not.toHaveCSS("cursor", /data:image/);
  }
  await expect(mascot).toHaveCSS("cursor", "grab");
  await page.emulateMedia({ forcedColors: "active" });
  await expect(hero).not.toHaveCSS("cursor", /data:image/);
  await expect(action).not.toHaveCSS("cursor", /data:image/);
});
