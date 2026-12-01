import type { Scoped } from "../runs/runs.types.js";

const pageSize = 100;

/** The cutoff fixes the workset; advancing by a stable key skips rows that leave it. */
export async function* scheduledPublishingRuns(
  db: Scoped,
  now: Date,
  dryRun: boolean,
): AsyncGenerator<string> {
  let after: string | undefined;
  for (;;) {
    const page: { id: string }[] = await db.videoRun.findMany({
      where: {
        state: "SCHEDULED",
        pauseReason: null,
        createdAt: { lte: now },
        ...(!dryRun ? { steps: { some: { key: "PACKAGING", state: "SUCCEEDED" as const } } } : {}),
        ...(after && { id: { gt: after } }),
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: pageSize,
    });
    for (const row of page) yield row.id;
    after = page.at(-1)?.id;
    if (!after || page.length < pageSize) return;
  }
}
