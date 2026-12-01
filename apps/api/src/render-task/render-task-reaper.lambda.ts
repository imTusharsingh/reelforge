import { ECSClient } from "@aws-sdk/client-ecs";
import { createDatabaseClient } from "@reelforge/database";
import { FargateRenderTransport } from "./fargate-render.js";
import { reapRenderTasks } from "./render-task-reaper.js";

export async function handler(): ReturnType<typeof reapRenderTasks> {
  const url = process.env.DATABASE_URL?.trim();
  if (!url || process.env.RENDER_TASK_REAPER_ENABLED !== "1")
    throw new Error("Render cleanup is not configured");
  const db = createDatabaseClient(url, 3);
  const clients = new Map<string, ECSClient>();
  try {
    return await reapRenderTasks(db, (region): FargateRenderTransport => {
      let client = clients.get(region);
      if (!client) {
        client = new ECSClient({ region, maxAttempts: 2 });
        clients.set(region, client);
      }
      return new FargateRenderTransport(client);
    });
  } finally {
    for (const client of clients.values()) client.destroy();
    await db.$disconnect();
  }
}
