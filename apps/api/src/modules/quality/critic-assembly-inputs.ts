import type { ModuleRef } from "@nestjs/core";
import { z } from "zod";
import { STORAGE_PORT, type StoragePort } from "../asset/storage/storage.port.js";
import {
  assemblyArchiveProblem,
  assemblyOutput,
  readManifestSource,
} from "../composition/assembly-archive.js";
import { missingShotReceipt, selectedShotReceipts } from "../composition/assembly-receipts.js";
import { LocalAssemblyFailure } from "../composition/local-assembly-failure.js";
import type { Context, Run, Scoped, Step } from "../runs/runs.types.js";

const savedShot = z.object({
  key: z.string().regex(/^shot-\d+$/u),
  checksumSha256: z.string(),
  providerJobId: z.string().nullable(),
});
const selectedShots = z.object({ selectedShots: z.array(savedShot).min(1) });

function invalidArchive(): LocalAssemblyFailure {
  return new LocalAssemblyFailure(
    "ASSEMBLY_MANIFEST_INVALID",
    "The original cut’s manifest is missing or invalid. Check storage backups or contact support. The completed reshoot and its charge were preserved.",
  );
}

function archiveReadFailure(error: unknown): never {
  switch (assemblyArchiveProblem(error)) {
    case "invalid":
      throw invalidArchive();
    case "retry":
      throw new LocalAssemblyFailure(
        "ASSEMBLY_MANIFEST_PENDING",
        "The original cut’s manifest could not be read. Check storage availability.",
        true,
      );
    default:
      throw error;
  }
}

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
  if (source?.kind !== "manifest" || !final || output?.manifestArchiveInvalid)
    throw invalidArchive();
  const storage = modules.get<StoragePort>(STORAGE_PORT, { strict: false });
  const archived = await readManifestSource(storage, context, source, run.id).catch(
    archiveReadFailure,
  );
  if (
    archived.briefId !== run.channelBriefId ||
    archived.briefVersion !== run.channelBriefVersion ||
    archived.videoChecksumSha256 !== final.checksumSha256
  )
    throw invalidArchive();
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
