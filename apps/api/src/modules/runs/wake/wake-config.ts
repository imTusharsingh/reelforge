type WakeConfig = { region: string; queueUrl: string; nudgeQueueUrl: string };

export function standardWakeQueueUrl(value: string, setting: string): string {
  try {
    const url = new URL(value);
    const queuePath = url.pathname.replace(/\/+$/u, "");
    if (
      url.protocol === "https:" &&
      queuePath &&
      !queuePath.endsWith(".fifo") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    ) {
      url.pathname = queuePath;
      return url.href;
    }
  } catch {
    // Report the setting name, not the supplied value.
  }
  throw new Error(`${setting} must be a standard HTTPS SQS queue URL`);
}

export function readWakeConfig(env: NodeJS.ProcessEnv = process.env): WakeConfig {
  const region = env.AWS_REGION?.trim();
  if (!region) throw new Error("Outbox mode requires AWS_REGION");
  const queueUrl = standardWakeQueueUrl(env.RUN_WAKE_QUEUE_URL ?? "", "RUN_WAKE_QUEUE_URL");
  const nudgeQueueUrl = standardWakeQueueUrl(
    env.RUN_WAKE_NUDGE_QUEUE_URL ?? "",
    "RUN_WAKE_NUDGE_QUEUE_URL",
  );
  if (queueUrl === nudgeQueueUrl) throw new Error("Relay and run queues must be separate");
  return { region, queueUrl, nudgeQueueUrl };
}
