import { afterEach, describe, expect, it, vi } from "vitest";
import { handler } from "./run-wake-lambda.js";

const { activate, boot } = vi.hoisted(() => ({ activate: vi.fn(), boot: vi.fn() }));
vi.mock("../../../app-module.js", () => ({
  AppModule: class FixtureApp {},
  mediaRuntimeGate: { activate },
}));
vi.mock("@nestjs/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@nestjs/core")>()),
  NestFactory: { createApplicationContext: boot },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("run wake function entry point", () => {
  it("refuses dual-worker configuration and fails preflight before creating a paid runtime", async () => {
    vi.stubEnv("RUN_QUEUE_BACKEND", "outbox");
    vi.stubEnv("REDIS_URL", "redis://127.0.0.1:1");
    await expect(handler({ Records: [] })).rejects.toThrow("outbox backend and no Redis");
    expect(activate).not.toHaveBeenCalled();
    expect(boot).not.toHaveBeenCalled();

    vi.stubEnv("REDIS_URL", "");
    activate.mockRejectedValueOnce(new Error("native tools unavailable"));
    await expect(handler({ Records: [] })).rejects.toThrow("native tools unavailable");
    expect(activate).toHaveBeenCalledOnce();
    expect(boot).not.toHaveBeenCalled();
  });
});
