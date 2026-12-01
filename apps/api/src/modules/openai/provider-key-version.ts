import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@reelforge/database";

const idSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const pinsSchema = z.object({ gemini: idSchema, xai: idSchema.nullable() }).strict();
export type ProviderKeyPins = z.infer<typeof pinsSchema>;
type KeyRow = Pick<
  Prisma.ProviderKeyGetPayload<object>,
  "workspaceId" | "providerId" | "ciphertext" | "nonce" | "tag" | "keyVersion"
>;

export async function retainKey(tx: Prisma.TransactionClient, row: KeyRow): Promise<string> {
  const { workspaceId, providerId, ciphertext, nonce, tag, keyVersion } = row;
  // Hash randomized encrypted bytes, never the plaintext credential.
  const id = createHash("sha256")
    .update(JSON.stringify([workspaceId, providerId, ciphertext, nonce, tag, keyVersion]))
    .digest("hex");
  // An insert with ON CONFLICT DO NOTHING is safe when two runs pin the same version at once.
  await tx.providerKeyVersion.createMany({
    data: { workspaceId, providerId, id, ciphertext, nonce, tag, keyVersion },
    skipDuplicates: true,
  });
  return id;
}

export function runProviderKeyPins(snapshot: unknown): ProviderKeyPins | undefined {
  if (!snapshot || typeof snapshot !== "object" || !("providerKeyPins" in snapshot))
    return undefined; // Pre-upgrade runs must be drained before changing their credentials.
  return pinsSchema.parse(snapshot.providerKeyPins);
}
