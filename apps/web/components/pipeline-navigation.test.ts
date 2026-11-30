import { expect, it } from "vitest";
import { studioDestinations, studioNavigationState } from "./pipeline-navigation";

it("links to the five creator studio destinations", () => {
  expect(studioDestinations().map(({ href }) => href)).toEqual([
    "/",
    "/approvals",
    "/publishing",
    "/ideas",
    "/settings",
  ]);
});

it.each([
  ["/", "/", "page"],
  ["/runs", "/", "location"],
  ["/runs/usage", "/", "location"],
  ["/runs/example", "/", "location"],
  ["/runs/example/review", "/approvals", "location"],
  ["/runs/example/reviewer", "/", "location"],
  ["/approvals/", "/approvals", "page"],
  ["/publishing/new", "/publishing", "location"],
  ["/publishing/posts/example", "/publishing", "location"],
  ["/publishing/accounts", "/settings", "location"],
  ["/settings/providers", "/settings", "location"],
  ["/channels", "/settings", "location"],
  ["/channels/example/brief", "/settings", "location"],
  ["/account", "/settings", "location"],
  ["/onboarding", "/", "location"],
  ["/ideas", "/ideas", "page"],
  ["/accounting", undefined, "location"],
  ["/publishing-settings", undefined, "location"],
])("groups %s under %s", (path, section, current) => {
  expect(studioNavigationState(path)).toEqual({ section, current });
});
