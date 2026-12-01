import { describe, expect, it } from "vitest";
import { staticStudioHref } from "./static-studio-routes";

const id = "00000000-0000-4000-8000-000000000003";
describe("static Studio links", () => {
  it.each([
    [`/runs/${id}`, `/runs/detail?runId=${id}`],
    [`/runs/${id}/review?source=review#notes`, `/runs/review?source=review&runId=${id}#notes`],
    [`/channels/${id}/brief`, `/channels/brief?channelId=${id}`],
    [`/channels/${id}`, `/channels/detail?channelId=${id}`],
    [`/publishing/posts/${id}`, `/publishing/posts/detail?postId=${id}`],
    ["/runs/usage", "/runs/usage"],
    ["https://example.invalid/runs/detail", "https://example.invalid/runs/detail"],
  ])("maps %s without changing its destination or identity", (original, expected) => {
    expect(staticStudioHref(original)).toBe(expected);
  });
});
