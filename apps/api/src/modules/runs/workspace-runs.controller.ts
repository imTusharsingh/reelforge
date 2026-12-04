import {
  Controller,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { AuthGuard, type AuthenticatedRequest } from "../identity/auth.guard.js";
import { WorkspaceService } from "../workspace/workspace.service.js";
import { RunsService } from "./runs.service.js";

@Controller("workspaces/:workspaceId/runs")
@UseGuards(AuthGuard)
export class WorkspaceRunsController {
  public constructor(
    private readonly workspaces: WorkspaceService,
    private readonly runs: RunsService,
  ) {}

  @Post(":runId/steps/:stepId/probe-director")
  @HttpCode(204)
  public async probeDirector(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId", ParseUUIDPipe) workspaceId: string,
    @Param("runId", ParseUUIDPipe) runId: string,
    @Param("stepId", ParseUUIDPipe) stepId: string,
  ): Promise<void> {
    const context = await this.workspaces.context(request.principal.userId, workspaceId);
    if (!this.runs.probeHeldDirector)
      throw new NotFoundException("Director recovery is unavailable");
    await this.runs.probeHeldDirector(context, runId, stepId);
  }
}
