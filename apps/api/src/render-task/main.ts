import "reflect-metadata";
import { open } from "node:fs/promises";
import { createStorageAdapter } from "../modules/asset/storage/storage.factory.js";
import { SpawnProcessRunner } from "../modules/composition/composition.engine.js";
import { LocalWordAligner } from "../modules/composition/media-alignment.js";
import { MediaRenderer } from "../modules/composition/media-render.js";
import { mediaRuntimeGate } from "../modules/composition/media-runtime.js";
import { withStoredRenderDeadline } from "./stored-render-deadline.js";
import { runStoredRenderTask } from "./stored-render-task.js";
import { runRenderTask } from "./render-task.js";
import {
  handoffCommand,
  retainedInputProtocol,
  retainedInputCommand,
  parseStoredRenderInvocation,
  verifyRenderExecutor,
} from "./render-task-protocol.js";

async function readTask(path: string): Promise<unknown> {
  const handle = await open(path, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("Invalid manifest file size");
    const bytes = Buffer.alloc(stat.size);
    const result = await handle.read({ buffer: bytes, position: 0 });
    if (result.bytesRead !== bytes.length) throw new Error("Incomplete manifest file");
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } finally {
    await handle.close();
  }
}

function stopHungRender(): never {
  process.stderr.write("ReelFurnace render reached its task runtime limit.\n");
  // End the container even if a native subprocess or storage operation is stuck.
  process.exit(1);
}

async function main(): Promise<void> {
  const path = process.argv[2];
  if (path === "--check-render-writer" && process.argv.length === 3) {
    process.stdout.write(`${retainedInputProtocol}\n`);
    return;
  }
  if (path === "--check-native") {
    await mediaRuntimeGate.activate();
    process.stdout.write("ReelFurnace native media is ready.\n");
    return;
  }

  if (!path) throw new Error("A render manifest file is required");
  const storage = createStorageAdapter();
  const renderer = new MediaRenderer(storage, new SpawnProcessRunner(), new LocalWordAligner());
  const port: Pick<MediaRenderer, "renderFromAssets"> = {
    renderFromAssets: async (args): ReturnType<MediaRenderer["renderFromAssets"]> => {
      await mediaRuntimeGate.activate();
      return renderer.renderFromAssets(args);
    },
  };
  const result =
    path === "--stored" || path === handoffCommand || path === retainedInputCommand
      ? await withStoredRenderDeadline(async () => {
          const reference = parseStoredRenderInvocation(process.argv.slice(2));
          await verifyRenderExecutor(reference, process.env.ECS_CONTAINER_METADATA_URI_V4);
          return runStoredRenderTask(reference, port, storage);
        }, stopHungRender)
      : await runRenderTask(await readTask(path), port, storage);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

try {
  await main();
} catch {
  // Do not include provider/storage identifiers, transcripts or secrets in task logs.
  process.stderr.write(
    "ReelFurnace render failed. Check the manifest, media and render runtime.\n",
  );
  process.exitCode = 1;
}
