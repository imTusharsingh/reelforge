import type { IconName } from "./ui/icon";

const destinations = [
  { name: "Studio", href: "/", icon: "studio" },
  { name: "Review queue", href: "/approvals", icon: "review" },
  { name: "Schedule", href: "/publishing", icon: "calendar" },
  { name: "Discovery", href: "/ideas", icon: "discovery" },
  { name: "Settings", href: "/settings", icon: "settings" },
] as const satisfies ReadonlyArray<{ name: string; href: string; icon: IconName }>;

type Section = (typeof destinations)[number]["href"];

export function studioDestinations(): typeof destinations {
  return destinations;
}

// Put cross-section routes before their URL parent. Group by complete path segments.
const sectionRoutes: ReadonlyArray<readonly [Section, RegExp]> = [
  ["/approvals", /^\/runs\/[^/]+\/review(?:\/|$)/u],
  ["/settings", /^\/(?:account|channels|publishing\/accounts)(?:\/|$)/u],
  ["/", /^(?:\/$|\/(?:runs|onboarding)(?:\/|$))/u],
];

export function studioNavigationState(pathname: string): {
  section: Section | undefined;
  current: "page" | "location";
} {
  const path = pathname.replace(/\/+$/u, "") || "/";
  const section =
    sectionRoutes.find(([, pattern]) => pattern.test(path))?.[0] ??
    destinations.find(({ href }) => path === href || path.startsWith(href + "/"))?.href;
  return { section, current: path === section ? "page" : "location" };
}
