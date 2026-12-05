import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from "@nestjs/common";
import {
  defaultProviderModels,
  parseProviderModels,
  providerModelOptions,
  type ProviderModels,
} from "@reelforge/ai-providers";
import type { Prisma } from "@reelforge/database";
import type { Database, WorkspaceContext } from "../identity/identity.types.js";

export const workspaceModelsInvalidCode = "WORKSPACE_PROVIDER_MODELS_INVALID";

export type WorkspaceModelSettings = {
  selected: ProviderModels;
  defaults: ProviderModels;
  options: typeof providerModelOptions;
  needsRepair?: true;
};

@Injectable()
export class WorkspaceModels {
  public constructor(@Inject("DATABASE") private readonly db: Database) {}

  /** Read within the run's transaction when capturing its effective model IDs. */
  public async resolve(
    context: WorkspaceContext,
    tx?: Prisma.TransactionClient | null,
  ): Promise<ProviderModels> {
    const stored = await this.read(context, tx);
    if (stored === null) return { ...defaultProviderModels };
    const selected = parseProviderModels(stored);
    if (!selected)
      throw new ConflictException({
        code: workspaceModelsInvalidCode,
        message: "The saved model selection is no longer supported. Update it in Settings.",
      });
    return selected;
  }

  public async get(context: WorkspaceContext): Promise<WorkspaceModelSettings> {
    const stored = await this.read(context);
    if (stored === null) return settings(defaultProviderModels);
    const selected = parseProviderModels(stored);
    return selected
      ? settings(selected)
      : { ...settings(defaultProviderModels), needsRepair: true };
  }

  private async read(
    context: WorkspaceContext,
    tx?: Prisma.TransactionClient | null,
  ): Promise<Prisma.JsonValue> {
    const workspace = await (tx ?? this.db).workspace.findFirst({
      where: { id: context.workspaceId, archivedAt: null },
      select: { providerModels: true },
    });
    if (!workspace) throw new ForbiddenException("Workspace access denied");
    return workspace.providerModels;
  }

  public async write(context: WorkspaceContext, body: unknown): Promise<WorkspaceModelSettings> {
    if (context.role !== "OWNER") throw new ForbiddenException("Owner permission required");
    const selected = parseProviderModels(body);
    if (!selected)
      throw new BadRequestException({
        code: "PROVIDER_MODELS_INVALID",
        message: "Choose a supported model for each provider capability.",
      });
    const write = await this.db.workspace.updateMany({
      where: {
        id: context.workspaceId,
        archivedAt: null,
        memberships: { some: { userId: context.userId, role: "OWNER" } },
      },
      data: { providerModels: selected },
    });
    if (write.count !== 1) throw new ForbiddenException("Workspace access denied");
    return settings(selected);
  }
}

function settings(selected: ProviderModels): WorkspaceModelSettings {
  return { selected, defaults: { ...defaultProviderModels }, options: providerModelOptions };
}
