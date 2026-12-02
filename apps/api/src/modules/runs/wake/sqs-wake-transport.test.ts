import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { describe, expect, it, vi } from "vitest";
import { sqsWakeTransport } from "./sqs-wake-transport.js";

const url = "https://sqs.ap-south-1.amazonaws.com/123456789012/reelfurnace-wakes";
const intent = {
  v: 1 as const,
  wakeId: "dcc6f193-a20f-4368-95e1-69b191df8df9",
  workspaceId: "8448b925-3e38-4455-9c33-91ce2302be5c",
};

describe("SQS wake transport", () => {
  it("sends only the strict, versioned wake pointer and requires acknowledgment", async () => {
    const client = new SQSClient({
      region: "ap-south-1",
      credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    });
    let acknowledged = true;
    const send = vi.spyOn(client, "send").mockImplementation((command) => {
      expect(command).toBeInstanceOf(SendMessageCommand);
      expect((command as SendMessageCommand).input).toEqual({
        QueueUrl: url,
        MessageBody: JSON.stringify(intent),
      });
      return Promise.resolve({ ...(acknowledged && { MessageId: "fixture" }), $metadata: {} });
    });
    try {
      const transport = sqsWakeTransport(client, url);
      await transport.send(intent);
      expect(send).toHaveBeenCalledTimes(1);
      acknowledged = false;
      await expect(transport.send(intent)).rejects.toThrow("did not acknowledge");
    } finally {
      client.destroy();
    }
  });
});
