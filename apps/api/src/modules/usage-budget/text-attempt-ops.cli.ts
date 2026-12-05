import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createDatabaseClient } from "@reelforge/database";
import { z } from "zod";
import { createStorageAdapter } from "../asset/storage/storage.factory.js";
import { inventoryDirectorCopies } from "./text-director-copy-cutover.js";
import {
  ingestMatchedTextReceipt,
  ingestMatchedTextRejection,
} from "./text-attempt-receipt-recovery.js";
import { recordDirectorReaderExit } from "./text-director-operator.js";
import { retireExitedTextSender } from "./text-sender-retirement.js";

const commands = {
  "retire-director": recordDirectorReaderExit,
  retire: retireExitedTextSender,
  receipt: ingestMatchedTextReceipt,
  reject: ingestMatchedTextRejection,
};

async function inventory(
  values: {
    workspace?: string | undefined;
    after?: string | undefined;
    apply?: boolean | undefined;
  },
  connection: string | undefined,
  argumentCount: number,
): Promise<void> {
  try {
    const workspaceId = z.uuid().parse(values.workspace);
    const after = z.uuid().optional().parse(values.after);
    if (!connection || argumentCount !== 1)
      throw new Error("Expected DATABASE_URL and one command");
    const db = createDatabaseClient(connection);
    try {
      console.log(
        await inventoryDirectorCopies(db, createStorageAdapter(), {
          workspaceId,
          ...(after && { after }),
          apply: values.apply === true,
        }),
      );
    } finally {
      await db.$disconnect();
    }
  } catch {
    const workspace = z.uuid().safeParse(values.workspace).data ?? "<workspace-uuid>";
    const after = values.after
      ? ` --after ${z.uuid().safeParse(values.after).data ?? "<cursor-uuid>"}`
      : "";
    console.error(
      `Director inventory failed. Check workspace and cursor UUIDs, database access and storage permissions. Resume this page with inventory-director-copies --workspace ${workspace}${after}${values.apply ? " --apply" : ""}.`,
    );
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      proof: { type: "string" },
      workspace: { type: "string" },
      after: { type: "string" },
      apply: { type: "boolean" },
    },
    allowPositionals: true,
  });
  const [command] = positionals;
  const connection = process.env.DATABASE_URL;
  if (command === "inventory-director-copies") {
    await inventory(values, connection, positionals.length);
    return;
  }
  if (!connection || positionals.length !== 1)
    throw new Error("Pass one operator command and DATABASE_URL.");
  if (
    !values.apply ||
    !values.proof ||
    (command !== "retire" &&
      command !== "retire-director" &&
      command !== "receipt" &&
      command !== "reject")
  )
    throw new Error(
      "Pass retire|retire-director|receipt|reject --proof <verified-audit.json> --apply and DATABASE_URL.",
    );
  const input: unknown = JSON.parse(await readFile(values.proof, "utf8"));
  const db = createDatabaseClient(connection);
  try {
    await commands[command](db, input);
    console.log(
      command === "retire-director"
        ? "Director reader exit proof recorded or exact replay confirmed. Recovery will reconcile settlement separately."
        : "Operator evidence recorded and folded, or exact replay confirmed.",
    );
  } finally {
    await db.$disconnect();
  }
}

await main().catch(() => {
  console.error(
    process.argv.slice(2).includes("inventory-director-copies")
      ? "Usage: inventory-director-copies --workspace <workspace-uuid> [--after <cursor-uuid>] [--apply]"
      : "Operator evidence did not finish. Check the proof schema, arm identity, audit times and database access, then replay the same proof.",
  );
  process.exitCode = 1;
});
