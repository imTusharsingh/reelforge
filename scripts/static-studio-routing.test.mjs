import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(
  new URL("../infra/static-studio-routing.js", import.meta.url),
  "utf8",
);
const route = runInNewContext(source + "\nhandler");
const id = "8448b925-3e38-4455-9c33-91ce2302be5c";
const run = (uri, querystring = {}, method = "GET") =>
  route({ request: { uri, querystring, method } });

test("static Studio keeps protected old deep links on the same origin", () => {
  const cases = [
    [`/runs/${id}`, "/runs/detail", "runId"],
    [`/runs/${id}/review`, "/runs/review", "runId"],
    [`/channels/${id}`, "/channels/detail", "channelId"],
    [`/channels/${id}/brief`, "/channels/brief", "channelId"],
    [`/publishing/posts/${id}`, "/publishing/posts/detail", "postId"],
  ];
  for (const [path, destination, param] of cases) {
    const result = run(path, { ref: { value: "my tab" }, [param]: { value: "spoof" } });
    assert.equal(result.statusCode, 302);
    assert.equal(result.headers.location.value, `${destination}?${param}=${id}&ref=my%20tab`);
  }
});

test("rewrites only static HTML paths and passes API and Next route assets through", () => {
  for (const path of [
    "/api/v1/runs",
    "/api/v1/session",
    "/runs/detail.txt",
    "/_next/static/main.js",
  ])
    assert.equal(run(path).uri, path);
  assert.equal(run("/").uri, "/index.html");
  assert.equal(run("/runs/detail").uri, "/runs/detail.html");
  assert.equal(run("/settings/providers/").uri, "/settings/providers.html");
  assert.equal(run(`/runs/${id}`, {}, "POST").uri, `/runs/${id}`);
});
