import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { describe, expect, it, vi } from "vitest";
import { nudgeRelay, relayDelaySeconds } from "./wake-nudge.js";

describe("event-driven relay nudges", () => {
  it.each([
    [0, 1],
    [500, 1],
    [1001, 2],
    [2_000_000, 900],
  ])("bounds a %ims wake delay to %i seconds", (delay, expected) => {
    expect(relayDelaySeconds(new Date(delay), 0)).toBe(expected);
  });

  it("sends a non-identifying delayed nudge to a standard queue", async () => {
    const client = new SQSClient({
      region: "ap-south-1",
      credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    });
    const send = vi.spyOn(client, "send").mockImplementation((command) => {
      expect(command).toBeInstanceOf(SendMessageCommand);
      expect((command as SendMessageCommand).input).toMatchObject({
        DelaySeconds: 20,
        MessageBody: '{"v":1,"type":"relay"}',
      });
      return Promise.resolve({ MessageId: "fixture", $metadata: {} });
    });
    const url = "https://sqs.ap-south-1.amazonaws.com/123456789012/fixture-relay";
    try {
      await nudgeRelay(client, url, 20);
      await expect(nudgeRelay(client, `${url}.fifo`, 20)).rejects.toThrow("standard HTTPS");
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      client.destroy();
    }
  });
});
