import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ProviderKeyVendorSchema, type ProviderKeyStatus } from "@reelforge/contracts";
import { z } from "zod";
import type { Database, WorkspaceContext } from "../identity/identity.types.js";
import { TokenVault } from "../social-accounts/token-vault.js";
import type { Prisma } from "@reelforge/database";
import { lockKeyPins, retainKey, type ProviderKeyPins } from "./provider-key-version.js";
import { providerKeyIssue } from "@reelforge/ai-providers";

export class ProviderKeyUnavailable extends ServiceUnavailableException {
  public constructor() {
    super({
      code: "WORKSPACE_PROVIDER_KEY_UNREADABLE",
      message: "The saved provider key cannot be read.",
    });
  }
}

const keySchema = z.object({ key: z.string().max(4096) }).strict();
export type Vendor = z.infer<typeof ProviderKeyVendorSchema>;

function last4(key: string): string | null {
  return key.length >= 8 ? key.slice(-4) : null;
}
export function parseVendor(value: string): Vendor {
  const parsed = ProviderKeyVendorSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestException("Unsupported provider");
  return parsed.data;
}
/** ADR-003 boundary: verified membership, workspace predicate on every query, no raw row responses. */
@Injectable()
export class ProviderKeys {
  public constructor(
    @Inject("DATABASE") private readonly db: Database,
    private readonly vault: TokenVault,
  ) {}
  public async write(
    context: WorkspaceContext,
    providerId: Vendor,
    body: unknown,
  ): Promise<{ configured: true }> {
    this.guard(context, true);
    const parsed = keySchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException("A provider key is required");
    const issue = providerKeyIssue(providerId, parsed.data.key);
    if (issue)
      throw new BadRequestException({ code: issue, message: "Enter a valid provider key" });
    const encrypted = this.vault.encrypt(parsed.data.key, `${context.workspaceId}:${providerId}`);
    const credential = { ...encrypted, keyLast4: last4(parsed.data.key) };
    await this.db.providerKey.upsert({
      where: { workspaceId_providerId: { workspaceId: context.workspaceId, providerId } },
      create: { workspaceId: context.workspaceId, providerId, ...credential },
      update: credential,
    });
    return { configured: true };
  }
  public async remove(context: WorkspaceContext, providerId: Vendor): Promise<void> {
    this.guard(context, true);
    await this.db.providerKey.deleteMany({
      where: { workspaceId: context.workspaceId, providerId },
    });
  }
  public async configured(
    context: WorkspaceContext,
    includeHints = false,
  ): Promise<ProviderKeyStatus> {
    this.guard(context, false);
    const rows = await this.db.providerKey.findMany({
      where: { workspaceId: context.workspaceId },
      select: {
        providerId: true,
        ciphertext: true,
        nonce: true,
        tag: true,
        keyVersion: true,
        keyLast4: true,
      },
    });
    const status: ProviderKeyStatus = { gemini: false, xai: false };
    for (const row of rows) {
      const vendor = ProviderKeyVendorSchema.safeParse(row.providerId);
      if (!vendor.success) continue;
      const providerId = vendor.data;
      let key: string;
      try {
        key = this.decrypt(context, providerId, row);
        if (providerKeyIssue(providerId, key)) throw new ProviderKeyUnavailable();
      } catch (error) {
        if (!(error instanceof ProviderKeyUnavailable)) throw error;
        (status.unreadable ??= []).push(providerId);
        continue;
      }

      status[providerId] = true;
      if (!includeHints) continue;
      const hint = last4(key);
      if (hint !== null) (status.keyLast4 ??= {})[providerId] = hint;
      if (context.role !== "OWNER" || row.keyLast4 === hint) continue;
      try {
        // Repair only the credential and suffix observed by this read.
        await this.db.providerKey.updateMany({
          where: {
            workspaceId: context.workspaceId,
            providerId,
            nonce: row.nonce,
            keyLast4: row.keyLast4,
          },
          data: { keyLast4: hint },
        });
      } catch {
        // Keep the derived hint and suppress query errors that may include credentials.
      }
    }
    return status;
  }
  /** Server-only resolver; never expose through a controller or return in health responses. */
  public async resolve(
    context: WorkspaceContext,
    providerId: Vendor,
    version?: string | null,
  ): Promise<string | undefined> {
    if (context.role === "VIEWER") throw new ForbiddenException("Editor permission required");
    this.guard(context, false);
    if (version === undefined) return this.read(context, providerId);
    if (version === null) return undefined;
    const row = await this.db.providerKeyVersion.findUnique({
      where: {
        workspaceId_providerId_id: { workspaceId: context.workspaceId, providerId, id: version },
      },
    });
    if (!row) throw new ProviderKeyUnavailable();
    return this.decrypt(context, providerId, row);
  }
  public async requireGenerationKey(context: WorkspaceContext): Promise<void> {
    if (providerKeyIssue("gemini", await this.read(context, "gemini")))
      throw new ConflictException({
        code: "WORKSPACE_GEMINI_KEY_REQUIRED",
        message: "Add a Gemini API key in Settings to generate a Short.",
      });
  }
  /** Captures the exact selected credentials inside the transaction that creates the run. */
  public async pinGenerationKeys(
    context: WorkspaceContext,
    tx: Prisma.TransactionClient,
  ): Promise<ProviderKeyPins> {
    this.guard(context, false);
    await lockKeyPins(tx, context.workspaceId);
    const rows = await tx.providerKey.findMany({
      where: { workspaceId: context.workspaceId, providerId: { in: ["gemini", "xai"] } },
    });
    const gemini = rows.find((row) => row.providerId === "gemini");
    if (!gemini || providerKeyIssue("gemini", this.decrypt(context, "gemini", gemini)))
      throw new ConflictException({
        code: "WORKSPACE_GEMINI_KEY_REQUIRED",
        message: "Add a Gemini API key in Settings to generate a Short.",
      });
    const xai = rows.find((row) => row.providerId === "xai");
    return { gemini: await retainKey(tx, gemini), xai: xai ? await retainKey(tx, xai) : null };
  }
  public async insightKey(context: WorkspaceContext): Promise<string | undefined> {
    if (context.role === "VIEWER") throw new ForbiddenException("Editor permission required");
    return this.read(context, "gemini");
  }
  private async read(context: WorkspaceContext, providerId: Vendor): Promise<string | undefined> {
    this.guard(context, false);
    const row = await this.db.providerKey.findUnique({
      where: { workspaceId_providerId: { workspaceId: context.workspaceId, providerId } },
    });
    if (!row) return undefined;
    return this.decrypt(context, providerId, row);
  }
  private decrypt(
    context: WorkspaceContext,
    providerId: Vendor,
    row: Pick<Prisma.ProviderKeyGetPayload<object>, "ciphertext" | "nonce" | "tag" | "keyVersion">,
  ): string {
    if (row.keyVersion !== "env-v1") throw new ProviderKeyUnavailable();
    try {
      return this.vault.decrypt(
        { ...row, keyVersion: "env-v1" },
        `${context.workspaceId}:${providerId}`,
      );
    } catch {
      throw new ProviderKeyUnavailable();
    }
  }
  private guard(context: WorkspaceContext, write: boolean): void {
    if (!context.workspaceId || !context.userId || (write && context.role !== "OWNER"))
      throw new ForbiddenException("Workspace owner required");
  }
}
