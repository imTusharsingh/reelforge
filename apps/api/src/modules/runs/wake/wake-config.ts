type WakeConfig = { region: string; queueUrl: string; nudgeQueueUrl: string };

export function standardWakeQueueUrl(value: string, setting: string, region?: string): string {
  try {
    const url = new URL(value);
    const queuePath = url.pathname.replace(/\/+$/u, "");
    const endpoint = /^sqs\.([a-z]{2}(?:-[a-z]+)+-\d+)\.amazonaws\.com(\.cn)?$/u.exec(url.hostname);
    if (
      url.protocol === "https:" &&
      endpoint &&
      (endpoint[2] !== undefined) === endpoint[1]!.startsWith("cn-") &&
      (region === undefined || endpoint[1] === region) &&
      /^\/\d{12}\/[A-Za-z0-9_-]{1,80}$/u.test(queuePath) &&
      !url.port &&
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
  const queueUrl = standardWakeQueueUrl(env.RUN_WAKE_QUEUE_URL ?? "", "RUN_WAKE_QUEUE_URL", region);
  const nudgeQueueUrl = standardWakeQueueUrl(
    env.RUN_WAKE_NUDGE_QUEUE_URL ?? "",
    "RUN_WAKE_NUDGE_QUEUE_URL",
    region,
  );
  if (queueUrl === nudgeQueueUrl) throw new Error("Relay and run queues must be separate");
  return { region, queueUrl, nudgeQueueUrl };
}
