import { Body, Controller, Get, Param, ParseUUIDPipe, Put, Req, UseGuards } from "@nestjs/common";
import { AuthGuard, type AuthenticatedRequest } from "../identity/auth.guard.js";
import { WorkspaceService } from "../workspace/workspace.service.js";
import { WorkspaceModels, type WorkspaceModelSettings } from "./workspace-models.js";

@Controller("workspaces/:workspaceId/providers/models")
@UseGuards(AuthGuard)
export class WorkspaceModelsController {
  public constructor(
    private readonly models: WorkspaceModels,
    private readonly workspaces: WorkspaceService,
  ) {}

  @Get()
  public async get(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId", ParseUUIDPipe) workspaceId: string,
  ): Promise<WorkspaceModelSettings> {
    return this.models.get(await this.workspaces.context(request.principal.userId, workspaceId));
  }

  @Put()
  public async write(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId", ParseUUIDPipe) workspaceId: string,
    @Body() body: unknown,
  ): Promise<WorkspaceModelSettings> {
    const context = await this.workspaces.context(request.principal.userId, workspaceId);
    return this.models.write(context, body);
  }
}
