import { handler } from "./run-wake-relay.js";

try {
  const result = await handler();
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch {
  process.stderr.write("ReelFurnace wake relay failed. Check its queue and database settings.\n");
  process.exitCode = 1;
}
