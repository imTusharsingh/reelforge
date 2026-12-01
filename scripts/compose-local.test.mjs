import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";

const boot = fileURLToPath(new URL("../infra/compose-local.mjs", import.meta.url));
const run = promisify(execFile);

test("Compose gates apps on successful migration and publishes only Studio on loopback", async () => {
  const { services } = parse(await readFile(new URL("../compose.yaml", import.meta.url), "utf8"), {
    merge: true,
  });
  assert.equal(services.migrate.build.target, "local");
  assert.equal(services.migrate.depends_on.postgres.condition, "service_healthy");
  assert.equal(services.api.depends_on.migrate.condition, "service_completed_successfully");
  assert.equal(services.api.depends_on.redis.condition, "service_healthy");
  assert.equal(services.worker.depends_on.api.condition, "service_healthy");
  assert.equal(services.studio.depends_on.api.condition, "service_healthy");
  assert.deepEqual(
    Object.keys(services).filter((key) => services[key].ports),
    ["studio"],
  );
  assert.match(services.studio.ports[0], /^127\.0\.0\.1:/);
  assert.deepEqual(services.api.volumes, services.worker.volumes);
  assert.equal(services.worker.environment.PUBLISH_DRY_RUN, "true");
  assert.equal(services.worker.environment.DISCOVERY_ENABLED, "false");
  assert.equal(services.worker.environment.PAID_TEXT_V3_ENABLED, "0");
  assert.ok(Object.values(services).every((service) => !service.env_file));
});

test("startup shares stable private keys without printing or overwriting them", async () => {
  const folder = await mkdtemp(join(tmpdir(), "reelfurnace-compose-test-"));
  const env = { REELFURNACE_LOCAL_KEYS_DIR: folder };
  const exec = (args) => run(process.execPath, [boot, ...args], { env });
  try {
    const results = await Promise.all([exec(["init"]), exec(["init"])]);
    assert.ok(results.every((result) => result.stdout === "" && result.stderr === ""));
    const file = join(folder, "keys.json");
    assert.deepEqual(await readdir(folder), ["keys.json"]);
    const keys = JSON.parse(await readFile(file, "utf8"));
    assert.equal(new Set(Object.values(keys)).size, 4);
    for (const key of Object.values(keys)) assert.equal(Buffer.from(key, "base64url").length, 32);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await exec(["init"]);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), keys);
    await exec([
      "run",
      process.execPath,
      "-e",
      "if (Buffer.from(process.env.RUN_ARTIFACT_SIGNING_KEY ?? '', 'base64url').length !== 32) process.exit(1)",
    ]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("migration gate refuses a corrupt key volume without printing or changing it", async () => {
  const folder = await mkdtemp(join(tmpdir(), "reelfurnace-compose-invalid-"));
  const env = { REELFURNACE_LOCAL_KEYS_DIR: folder };
  const file = join(folder, "keys.json");
  const corrupt = "not JSON: fixture-secret";
  try {
    await writeFile(file, corrupt, { mode: 0o600 });
    for (const args of [["init"], ["run", process.execPath, "-e", "process.exit(0)"]]) {
      await assert.rejects(run(process.execPath, [boot, ...args], { env }), (error) => {
        assert.match(error.stderr, /Invalid development keys file/u);
        assert.doesNotMatch(error.stderr, /fixture-secret/u);
        return true;
      });
    }
    assert.equal(await readFile(file, "utf8"), corrupt);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the full-size HTTP image is separate from the opt-in buffered adapter", async () => {
  const dockerfile = await readFile(new URL("../infra/Dockerfile.render", import.meta.url), "utf8");
  const sections = dockerfile.split(/^FROM /mu).slice(1);
  const native = sections.find((section) => section.startsWith("native-base AS api-http"));
  const buffered = sections.find((section) => section.startsWith("api-http AS api-lambda"));
  const command = (section) => JSON.parse(/^CMD (.+)$/mu.exec(section)[1]);
  assert.deepEqual(command(native), ["node", "apps/api/dist/main.js"]);
  assert.doesNotMatch(native, /lambda-adapter/u);
  const [shell, ...args] = command(buffered);
  await assert.rejects(run(shell, args, { env: {} }), {
    code: 1,
    stderr: /requires a verified native media origin/u,
  });
});
