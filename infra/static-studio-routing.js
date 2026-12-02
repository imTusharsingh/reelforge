// CloudFront Functions viewer-request, static behavior only. The separate
// /api/v1/* behavior must forward session cookies and query to the API.
const idPattern = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const legacy = [
  [new RegExp("^/runs/(" + idPattern + ")/review/?$", "i"), "/runs/review", "runId"],
  [new RegExp("^/runs/(" + idPattern + ")/?$", "i"), "/runs/detail", "runId"],
  [new RegExp("^/channels/(" + idPattern + ")/brief/?$", "i"), "/channels/brief", "channelId"],
  [new RegExp("^/channels/(" + idPattern + ")/?$", "i"), "/channels/detail", "channelId"],
  [
    new RegExp("^/publishing/posts/(" + idPattern + ")/?$", "i"),
    "/publishing/posts/detail",
    "postId",
  ],
];

function handler(event) {
  const request = event.request;
  const uri = request.uri;
  if (uri === "/api/v1" || uri.startsWith("/api/v1/")) return request;
  if (request.method !== "GET" && request.method !== "HEAD") return request;
  for (const [pattern, path, param] of legacy) {
    const match = pattern.exec(uri);
    if (!match) continue;
    const pairs = [param + "=" + encodeURIComponent(match[1])];
    const query = request.querystring || {};
    for (const key of Object.keys(query)) {
      if (key === param) continue;
      const value = query[key];
      for (const item of value.multiValue || [value]) {
        pairs.push(encodeURIComponent(key) + "=" + encodeURIComponent(item.value));
      }
    }
    return {
      statusCode: 302,
      headers: {
        location: { value: path + "?" + pairs.join("&") },
        "cache-control": { value: "private, no-store" },
      },
    };
  }
  const clean = uri.length > 1 ? uri.replace(/\/$/, "") : uri;
  if (clean === "/") request.uri = "/index.html";
  else if (!clean.slice(clean.lastIndexOf("/") + 1).includes(".")) request.uri = clean + ".html";
  return request;
}

// The CloudFront runtime calls this named entry point.
void handler;
