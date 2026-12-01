import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { link, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

const names = [
  "RUN_ARTIFACT_SIGNING_KEY",
  "PROVIDER_KEY_ENCRYPTION_KEY",
  "SOCIAL_TOKEN_ENCRYPTION_KEY",
  "PUBLISH_SESSION_ENCRYPTION_KEY",
];
const directory = process.env.REELFURNACE_LOCAL_KEYS_DIR ?? "/var/lib/reelfurnace/keys";
const location = join(directory, "keys.json");
const developmentKeys = /^[-_A-Za-z0-9]{43}$/u;

async function initializeKeys() {
  const temp = join(directory, `keys-${randomBytes(12).toString("hex")}.tmp`);
  const file = await open(temp, "wx", 0o600);
  try {
    await file.writeFile(
      JSON.stringify(
        Object.fromEntries(names.map((name) => [name, randomBytes(32).toString("base64url")])),
      ),
    );
  } finally {
    await file.close();
  }
  try {
    await link(temp, location);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

async function readKeys() {
  const text = await readFile(location, "utf8");
  let keys;
  try {
    keys = JSON.parse(text);
  } catch {
    throw new Error("Invalid development keys file; restore the original key volume.");
  }
  for (const name of names) {
    if (typeof keys?.[name] !== "string" || !developmentKeys.test(keys[name]))
      throw new Error(`Invalid development key: ${name}`);
  }
  return keys;
}

const [mode, command, ...args] = process.argv.slice(2);
if (mode === "init") {
  try {
    await readKeys();
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await initializeKeys();
    await readKeys();
  }
} else if (mode === "run" && command) {
  const keys = await readKeys();
  for (const name of names) process.env[name] = keys[name];
  const child = spawn(command, args, { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
  child.once("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once("exit", (code) => {
    process.exitCode = code ?? 1;
  });
} else {
  throw new Error("Expected init or run");
}
