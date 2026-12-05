import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import type { z } from "zod";
import { standardWakeQueueUrl } from "./wake-config.js";
import { wakeMessage } from "./run-wake-outbox.js";

type Message = z.infer<typeof wakeMessage>;

/** Queue bodies intentionally carry a tenant/wake reference, never run inputs or credentials. */
export function sqsWakeTransport(
  client: Pick<SQSClient, "send">,
  queueUrl: string,
): { send(message: Message): Promise<void> } {
  const url = standardWakeQueueUrl(queueUrl, "RUN_WAKE_QUEUE_URL");
  return {
    async send(message): Promise<void> {
      const accepted = await client.send(
        new SendMessageCommand({
          QueueUrl: url,
          MessageBody: JSON.stringify(wakeMessage.parse(message)),
        }),
        { abortSignal: AbortSignal.timeout(8000) },
      );
      if (!accepted.MessageId) throw new Error("SQS did not acknowledge the wake");
    },
  };
}
