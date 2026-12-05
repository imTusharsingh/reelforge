import { describe, expect, it, vi } from "vitest";
import { createOrchestrationRuntime } from "./factory.js";
import { OrchestrationWorkerHandler } from "./handler.js";

const { boot, consumer } = vi.hoisted(() => ({ boot: vi.fn(), consumer: vi.fn() }));
vi.mock("@nestjs/core", () => ({ NestFactory: { createApplicationContext: boot } }));
vi.mock("@reelforge/api/app-module", () => ({ AppModule: class FixtureApp {} }));
vi.mock("./video-runs.js", () => ({ createVideoRunsConsumer: consumer }));

describe("outbox worker bridge", () => {
  it("recovers existing settlements without starting another run consumer", async () => {
    const recover = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const get = vi.fn().mockReturnValue({ recover });
    boot.mockResolvedValue({ get, close });
    const runtime = await createOrchestrationRuntime({
      DATABASE_URL: "fixture",
      RUN_QUEUE_BACKEND: "outbox",
    });
    const worker = new OrchestrationWorkerHandler(runtime);
    await worker.tick();
    expect(get).toHaveBeenCalledExactlyOnceWith("VIDEO_RUN_RUNTIME");
    expect(consumer).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledExactlyOnceWith({ settlementsOnly: true });
    await worker.stop();
    expect(close).toHaveBeenCalledOnce();
  });
});
