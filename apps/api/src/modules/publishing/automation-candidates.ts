import type { Scoped } from "../runs/runs.types.js";

const pageSize = 100;

/** Keep slot allocation oldest-first without re-reading rows already handled this tick. */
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
        ...(after && { id: { not: after } }),
        ...(!dryRun ? { steps: { some: { key: "PACKAGING", state: "SUCCEEDED" as const } } } : {}),
      },
      select: { id: true },
      // Resolve the cursor timestamp in Postgres: JS Date would lose microseconds.
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      ...(after && { cursor: { id: after } }),
      take: pageSize,
    });
    for (const row of page) yield row.id;
    after = page.at(-1)?.id;
    if (!after || page.length < pageSize) return;
  }
}
