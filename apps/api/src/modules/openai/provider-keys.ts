import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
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

const vendorSchema = z.enum(["gemini", "xai"]);
const keySchema = z.object({ key: z.string().max(4096) }).strict();
export type Vendor = z.infer<typeof vendorSchema>;
export type ProviderKeyStatus = Record<Vendor, boolean> & { unreadable?: Vendor[] };
export function parseVendor(value: string): Vendor {
  const parsed = vendorSchema.safeParse(value);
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
    await this.db.providerKey.upsert({
      where: { workspaceId_providerId: { workspaceId: context.workspaceId, providerId } },
      create: { workspaceId: context.workspaceId, providerId, ...encrypted },
      update: encrypted,
    });
    return { configured: true };
  }
  public async remove(context: WorkspaceContext, providerId: Vendor): Promise<void> {
    this.guard(context, true);
    await this.db.providerKey.deleteMany({
      where: { workspaceId: context.workspaceId, providerId },
    });
  }
  public async configured(context: WorkspaceContext): Promise<ProviderKeyStatus> {
    this.guard(context, false);
    const rows = await this.db.providerKey.findMany({
      where: { workspaceId: context.workspaceId },
      select: { providerId: true, ciphertext: true, nonce: true, tag: true, keyVersion: true },
    });
    const status: ProviderKeyStatus = { gemini: false, xai: false };
    for (const row of rows) {
      const vendor = vendorSchema.safeParse(row.providerId);
      if (!vendor.success) continue;
      try {
        if (providerKeyIssue(vendor.data, this.decrypt(context, vendor.data, row)))
          throw new ProviderKeyUnavailable();
        status[vendor.data] = true;
      } catch (error) {
        if (!(error instanceof ProviderKeyUnavailable)) throw error;
        (status.unreadable ??= []).push(vendor.data);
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
