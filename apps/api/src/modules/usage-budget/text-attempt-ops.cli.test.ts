import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";

it("reports the exact inventory page and mode to retry on an operational error", async () => {
  const workspace = randomUUID(),
    cursor = randomUUID();
  const argv = process.argv,
    exitCode = process.exitCode;
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    process.argv = [
      ...argv.slice(0, 2),
      "inventory-director-copies",
      "--workspace",
      workspace,
      `--after=${cursor}`,
      "--apply",
    ];
    vi.stubEnv("STORAGE_DRIVER", "unavailable-fixture-driver");
    await import("./text-attempt-ops.cli.js");
    expect(process.exitCode).toBe(1);
    expect(output).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        `database access and storage permissions. Resume this page with inventory-director-copies --workspace ${workspace} --after ${cursor} --apply`,
      ),
    );
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.unstubAllEnvs();
    output.mockRestore();
  }
});
