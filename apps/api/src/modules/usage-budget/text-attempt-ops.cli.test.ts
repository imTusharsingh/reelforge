import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";

const proofFailure =
  "Operator evidence did not finish. Check the proof schema, arm identity, audit times and database access, then replay the same proof.";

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

it.each([["--workspace"], ["--unvalidated-private-option"]])(
  "shows sanitized inventory usage for malformed arguments",
  async (argument) => {
    const { argv, exitCode } = process;
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.argv = [...argv.slice(0, 2), "inventory-director-copies", argument];
      vi.resetModules();
      await import("./text-attempt-ops.cli.js");
      expect(process.exitCode).toBe(1);
      expect(output).toHaveBeenCalledExactlyOnceWith(
        "Usage: inventory-director-copies --workspace <workspace-uuid> [--after <cursor-uuid>] [--apply]",
      );
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
      output.mockRestore();
    }
  },
);

it("reports a proof failure when the proof filename matches the inventory command", async () => {
  const { argv, exitCode } = process;
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const readFile = vi.fn().mockRejectedValue(new Error("private proof read failure"));
  vi.doMock("node:fs/promises", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    readFile,
  }));
  try {
    process.argv = [
      ...argv.slice(0, 2),
      "retire",
      "--proof",
      "inventory-director-copies",
      "--apply",
    ];
    vi.stubEnv("DATABASE_URL", "postgresql://unused@127.0.0.1:1/unused");
    vi.resetModules();
    await import("./text-attempt-ops.cli.js");
    expect(readFile).toHaveBeenCalledExactlyOnceWith("inventory-director-copies", "utf8");
    expect(process.exitCode).toBe(1);
    expect(output).toHaveBeenCalledExactlyOnceWith(proofFailure);
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.doUnmock("node:fs/promises");
    vi.unstubAllEnvs();
    output.mockRestore();
  }
});

it.each(["split", "inline"])(
  "ignores a %s proof option before the command when strict parsing fails",
  async (optionForm) => {
    const { argv, exitCode } = process;
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    const proofArgs =
      optionForm === "split"
        ? ["--proof", "inventory-director-copies"]
        : ["--proof=inventory-director-copies"];
    try {
      process.argv = [...argv.slice(0, 2), ...proofArgs, "retire", "--unvalidated-private-option"];
      vi.resetModules();
      await import("./text-attempt-ops.cli.js");
      expect(process.exitCode).toBe(1);
      expect(output).toHaveBeenCalledExactlyOnceWith(proofFailure);
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
      output.mockRestore();
    }
  },
);

it.each([false, true])("routes exact render proof and sanitizes failure (%s)", async (fail) => {
  const { argv, exitCode } = process;
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const db = { $disconnect: vi.fn().mockResolvedValue(undefined) };
  const proof = { reference: "private proof body" };
  const readFile = vi.fn().mockResolvedValue(JSON.stringify(proof));
  const recordLegacyRenderProof = vi.fn().mockImplementation(() => {
    if (fail) throw new Error(proof.reference);
  });
  vi.doMock("node:fs/promises", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    readFile,
  }));
  vi.doMock("@reelforge/database", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@reelforge/database")>()),
    createDatabaseClient: (): typeof db => db,
  }));
  vi.doMock("../../render-task/render-preview-operator.js", () => ({ recordLegacyRenderProof }));
  try {
    process.exitCode = 0;
    process.argv = [...argv.slice(0, 2), "recover-render", "--proof", "audit.json", "--apply"];
    vi.stubEnv("DATABASE_URL", "postgresql://unused@127.0.0.1:1/unused");
    vi.resetModules();
    await import("./text-attempt-ops.cli.js");
    expect(readFile).toHaveBeenCalledExactlyOnceWith("audit.json", "utf8");
    expect(recordLegacyRenderProof).toHaveBeenCalledExactlyOnceWith(db, proof);
    expect(db.$disconnect).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(fail ? 1 : 0);
    if (fail) {
      expect(errors).toHaveBeenCalledExactlyOnceWith(
        "Render recovery proof was not confirmed. Check the verified proof, exact ECS admission and database access, then replay the same proof.",
      );
      expect(output).not.toHaveBeenCalled();
    } else {
      expect(output).toHaveBeenCalledExactlyOnceWith(
        "Render recovery proof recorded or exact replay confirmed. No replacement render was authorized.",
      );
      expect(errors).not.toHaveBeenCalled();
    }
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.doUnmock("../../render-task/render-preview-operator.js");
    vi.doUnmock("@reelforge/database");
    vi.doUnmock("node:fs/promises");
    vi.unstubAllEnvs();
    errors.mockRestore();
    output.mockRestore();
  }
});
