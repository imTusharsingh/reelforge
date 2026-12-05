import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createDatabaseClient } from "@reelforge/database";
import { z } from "zod";
import { recordLegacyRenderProof } from "../../render-task/render-preview-operator.js";
import { createStorageAdapter } from "../asset/storage/storage.factory.js";
import { inventoryDirectorCopies } from "./text-director-copy-cutover.js";
import {
  ingestMatchedTextReceipt,
  ingestMatchedTextRejection,
} from "./text-attempt-receipt-recovery.js";
import { recordDirectorReaderExit } from "./text-director-operator.js";
import { retireExitedTextSender } from "./text-sender-retirement.js";

const commands = {
  "recover-render": recordLegacyRenderProof,
  "retire-director": recordDirectorReaderExit,
  retire: retireExitedTextSender,
  receipt: ingestMatchedTextReceipt,
  reject: ingestMatchedTextRejection,
};

const renderProofUsage = "Usage: recover-render --proof <verified-audit.json> --apply";
const proofRecorded = {
  "recover-render":
    "Render recovery proof recorded or exact replay confirmed. No replacement render was authorized.",
  "retire-director":
    "Director reader exit proof recorded or exact replay confirmed. Recovery will reconcile settlement separately.",
};

const operatorArguments = {
  options: {
    proof: { type: "string" },
    workspace: { type: "string" },
    after: { type: "string" },
    apply: { type: "boolean" },
  },
  allowPositionals: true,
} as const;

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

type OperatorArguments = ReturnType<typeof parseArgs<typeof operatorArguments>>;

async function dispatch({ values, positionals }: OperatorArguments): Promise<void> {
  const [command] = positionals;
  const connection = process.env.DATABASE_URL;
  if (command === "inventory-director-copies") {
    await inventory(values, connection, positionals.length);
    return;
  }
  if (
    command === "recover-render" &&
    (positionals.length !== 1 ||
      !values.apply ||
      !values.proof ||
      values.workspace !== undefined ||
      values.after !== undefined)
  ) {
    reportFailure(command, true);
    return;
  }
  if (!connection || positionals.length !== 1)
    throw new Error("Pass one operator command and DATABASE_URL.");
  if (
    !values.apply ||
    !values.proof ||
    (command !== "recover-render" &&
      command !== "retire" &&
      command !== "retire-director" &&
      command !== "receipt" &&
      command !== "reject")
  )
    throw new Error(
      "Pass recover-render|retire|retire-director|receipt|reject --proof <verified-audit.json> --apply and DATABASE_URL.",
    );
  const input: unknown = JSON.parse(await readFile(values.proof, "utf8"));
  const db = createDatabaseClient(connection);
  try {
    await commands[command](db, input);
    console.log(
      command === "retire-director" || command === "recover-render"
        ? proofRecorded[command]
        : "Operator evidence recorded and folded, or exact replay confirmed.",
    );
  } finally {
    await db.$disconnect();
  }
}

function reportFailure(command: string | undefined, usage = false): void {
  if (command === "recover-render") {
    console.error(
      usage
        ? renderProofUsage
        : "Render recovery proof was not confirmed. Check the verified proof, exact ECS admission and database access, then replay the same proof.",
    );
    process.exitCode = 1;
    return;
  }
  console.error(
    command === "inventory-director-copies"
      ? "Usage: inventory-director-copies --workspace <workspace-uuid> [--after <cursor-uuid>] [--apply]"
      : "Operator evidence did not finish. Check the proof schema, arm identity, audit times and database access, then replay the same proof.",
  );
  process.exitCode = 1;
}

async function main(): Promise<void> {
  let args: OperatorArguments;
  try {
    args = parseArgs(operatorArguments);
  } catch {
    // Recover the command position for the diagnostic only. Never dispatch a permissive parse.
    const [command] = parseArgs({ ...operatorArguments, strict: false }).positionals;
    reportFailure(command, true);
    return;
  }
  try {
    await dispatch(args);
  } catch {
    reportFailure(args.positionals[0]);
  }
}

await main();
