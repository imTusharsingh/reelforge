const idPattern = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const studioEntityId = new RegExp(`^${idPattern}$`, "iu");
const legacyRoutes = [
  [new RegExp(`^/runs/(${idPattern})/review/?$`, "iu"), "/runs/review", "runId"],
  [new RegExp(`^/runs/(${idPattern})/?$`, "iu"), "/runs/detail", "runId"],
  [new RegExp(`^/channels/(${idPattern})/brief/?$`, "iu"), "/channels/brief", "channelId"],
  [new RegExp(`^/channels/(${idPattern})/?$`, "iu"), "/channels/detail", "channelId"],
  [new RegExp(`^/publishing/posts/(${idPattern})/?$`, "iu"), "/publishing/posts/detail", "postId"],
] as const;

export function staticStudioHref(href: string): string {
  if (!href.startsWith("/") || href.startsWith("//")) return href;
  const url = new URL(href, "https://studio.invalid");
  for (const [pattern, destination, param] of legacyRoutes) {
    const id = pattern.exec(url.pathname)?.[1];
    if (id) {
      url.searchParams.set(param, id);
      return `${destination}${url.search}${url.hash}`;
    }
  }
  return href;
}
