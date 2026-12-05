import { afterEach, describe, expect, it, vi } from "vitest";
import { RunsModule } from "../runs.module.js";
import type { RunsService } from "../runs.service.js";
import { readWakeConfig } from "./wake-config.js";

const prefix = "https://sqs.ap-south-1.amazonaws.com/123456789012";
const fixture = {
  AWS_REGION: "ap-south-1",
  RUN_WAKE_QUEUE_URL: `${prefix}/shorts`,
  RUN_WAKE_NUDGE_QUEUE_URL: `${prefix}/relay`,
};

afterEach(() => vi.unstubAllEnvs());

describe("outbox configuration", () => {
  it.each([
    ["AWS_REGION", "", "AWS_REGION"],
    ["RUN_WAKE_QUEUE_URL", "", "RUN_WAKE_QUEUE_URL"],
    ["RUN_WAKE_QUEUE_URL", `${prefix}/shorts.fifo/`, "standard HTTPS"],
    ["RUN_WAKE_QUEUE_URL", "https://example.test/123456789012/shorts", "standard HTTPS"],
    [
      "RUN_WAKE_QUEUE_URL",
      "https://sqs.us-east-1.amazonaws.com/123456789012/shorts",
      "standard HTTPS",
    ],
    ["RUN_WAKE_QUEUE_URL", `${prefix}/invalid/path`, "standard HTTPS"],
    ["RUN_WAKE_NUDGE_QUEUE_URL", "", "RUN_WAKE_NUDGE_QUEUE_URL"],
    ["RUN_WAKE_NUDGE_QUEUE_URL", `${prefix}/shorts/`, "must be separate"],
  ] as const)("refuses invalid %s before enabling the API queue", (setting, value, error) => {
    vi.stubEnv("RUN_QUEUE_BACKEND", "outbox");
    vi.stubEnv("REDIS_URL", "");
    for (const [key, config] of Object.entries(fixture)) vi.stubEnv(key, config);
    vi.stubEnv(setting, value);
    const runs = { queue: null, store: { useWakeOutbox: false } };
    expect(() => new RunsModule(runs as unknown as RunsService).onModuleInit()).toThrow(error);
    expect(runs).toEqual({ queue: null, store: { useWakeOutbox: false } });
  });

  it("normalizes two valid standard queue endpoints", () => {
    expect(readWakeConfig({ ...fixture, RUN_WAKE_NUDGE_QUEUE_URL: `${prefix}/relay/` })).toEqual({
      region: fixture.AWS_REGION,
      queueUrl: fixture.RUN_WAKE_QUEUE_URL,
      nudgeQueueUrl: fixture.RUN_WAKE_NUDGE_QUEUE_URL,
    });
  });
});
