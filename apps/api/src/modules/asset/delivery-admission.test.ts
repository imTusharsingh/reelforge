import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { claimMediaDelivery } from "./delivery-admission.js";

class Delivery extends EventEmitter {
  public destroyed = false;

  public finish(): void {
    this.emit("finish");
  }

  public disconnect(): void {
    this.destroyed = true;
    this.emit("close");
  }
}

async function fillSlots(): Promise<Delivery[]> {
  const active = Array.from({ length: 4 }, () => new Delivery());
  await Promise.all(active.map(claimMediaDelivery));
  return active;
}

afterEach(() => vi.useRealTimers());

it("admits the final video after a burst of storyboard thumbnail requests", async () => {
  const thumbnails = await fillSlots();
  const fifthThumbnail = new Delivery();
  const video = new Delivery();
  const admissions: string[] = [];
  const thumbnailWait = claimMediaDelivery(fifthThumbnail).then(() => admissions.push("thumbnail"));
  const videoWait = claimMediaDelivery(video).then(() => admissions.push("video"));

  await Promise.resolve();
  expect(admissions).toEqual([]);
  thumbnails[0]!.finish();
  await thumbnailWait;
  expect(admissions).toEqual(["thumbnail"]);

  fifthThumbnail.finish();
  await videoWait;
  expect(admissions).toEqual(["thumbnail", "video"]);
  video.finish();
  thumbnails.forEach((response) => response.finish());
});

it("removes a disconnected queued request without using capacity", async () => {
  const active = await fillSlots();
  const abandoned = new Delivery();
  const video = new Delivery();
  const abandonedWait = expect(claimMediaDelivery(abandoned)).rejects.toThrow(
    "Media delivery is busy",
  );
  const videoWait = claimMediaDelivery(video);

  abandoned.disconnect();
  await abandonedWait;
  expect(abandoned.listenerCount("close")).toBe(0);

  active[0]!.disconnect();
  await videoWait;
  video.finish();
  active.forEach((response) => response.finish());
});

it("bounds the backlog and times out when all active requests stay busy", async () => {
  vi.useFakeTimers();
  const active = await fillSlots();
  const waiting = Array.from({ length: 8 }, () => new Delivery());
  const backlog = waiting.map((response) =>
    expect(claimMediaDelivery(response)).rejects.toThrow("Media delivery is busy"),
  );
  await expect(claimMediaDelivery(new Delivery())).rejects.toThrow("Media delivery is busy");

  await vi.advanceTimersByTimeAsync(1500);
  await Promise.all(backlog);
  expect(waiting.every((response) => response.listenerCount("close") === 0)).toBe(true);
  active.forEach((response) => response.finish());
});
