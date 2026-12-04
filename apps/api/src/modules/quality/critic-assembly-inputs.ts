import type { ModuleRef } from "@nestjs/core";
import { z } from "zod";
import { STORAGE_PORT, type StoragePort } from "../asset/storage/storage.port.js";
import { assemblyOutput, readManifestSource } from "../composition/assembly-archive.js";
import { missingShotReceipt, selectedShotReceipts } from "../composition/assembly-receipts.js";
import type { Context, Run, Scoped, Step } from "../runs/runs.types.js";

const savedShot = z.object({
  key: z.string().regex(/^shot-\d+$/u),
  checksumSha256: z.string(),
  providerJobId: z.string().nullable(),
});
const selectedShots = z.object({ selectedShots: z.array(savedShot).min(1) });

/** Old archives recorded the rendered receipts in the manifest rather than the step input. */
async function archivedShots(
  modules: ModuleRef,
  context: Context,
  run: Run,
  cached: Step,
): Promise<z.infer<typeof savedShot>[]> {
  const output = assemblyOutput.safeParse(cached.output).data;
  const manifest = output?.storageArtifacts.find((artifact) => artifact.kind === "manifest");
  const source = manifest ?? output?.pendingManifest;
  const final = output?.storageArtifacts.find((artifact) => artifact.kind === "final");
  if (!source || !final) throw missingShotReceipt();
  const storage = modules.get<StoragePort>(STORAGE_PORT, { strict: false });
  const archived = await readManifestSource(storage, context, source, run.id);
  if (
    archived.briefId !== run.channelBriefId ||
    archived.briefVersion !== run.channelBriefVersion ||
    archived.videoChecksumSha256 !== final.checksumSha256
  )
    throw missingShotReceipt();
  // Read the same last-per-ordinal receipt that CriticEvidence uses for this archived cut.
  const shots = archived.receipts.filter((receipt) => /^shot-\d+$/u.test(receipt.key));
  return [...new Map(shots.map((shot) => [shot.key, shot])).values()];
}

export async function assemblyInputsChanged(
  modules: ModuleRef,
  db: Scoped,
  context: Context,
  run: Run,
  cached: Step,
  changed: Step[],
): Promise<boolean> {
  const saved = selectedShots.safeParse(cached.input).data?.selectedShots;
  if (!saved && changed.some((step) => step.key === "REEDIT" && step.createdAt > cached.createdAt))
    return true; // An unrecognized (nonempty) legacy edit is not assumed to be a no-op.
  const previous = saved ?? (await archivedShots(modules, context, run, cached));
  if (
    !previous.length ||
    changed.some(
      (step) => step.key.startsWith("shot-") && !previous.some((s) => s.key === step.key),
    )
  )
    throw missingShotReceipt();
  const current = await selectedShotReceipts(
    db,
    run.id,
    previous.map((s) => Number(s.key.slice(5))),
  );
  return current.some(
    (shot, i) =>
      shot.checksumSha256 !== previous[i]!.checksumSha256 ||
      shot.providerJobId !== previous[i]!.providerJobId,
  );
}
