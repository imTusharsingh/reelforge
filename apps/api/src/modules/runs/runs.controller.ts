import { claimMediaDelivery } from "../asset/delivery-admission.js";
import { sendLargeLegacyArtifact } from "./legacy-artifact.js";
import {
  defaultContentFilename,
  sendMediaContent,
  singleHeaderValue,
} from "../asset/content-delivery.js";
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  Sse,
  UseGuards,
} from "@nestjs/common";
import type { MessageEvent } from "@nestjs/common";
import type { Observable } from "rxjs";
import type { Response } from "express";
import { z } from "zod";
import type { RunProgressProbe } from "@reelforge/contracts";
import { NotFoundException } from "@nestjs/common";
import { AuthGuard, type AuthenticatedRequest } from "../identity/auth.guard.js";
import { WorkspaceService } from "../workspace/workspace.service.js";
import { RunsService } from "./runs.service.js";
import {
  attachRecoveredTextEvidence,
  RecoveredTextEvidenceSchema,
} from "./recovered-text-evidence.js";
import { reaskTextAttempt } from "../usage-budget/text-attempt-owner.js";
import { RunsControl } from "./runs.control.js";
import { RunsArtifacts } from "./runs.artifacts.js";
import { RunCreateSchema, type Context } from "./runs.types.js";

@Controller("runs")
@UseGuards(AuthGuard)
export class RunsController {
  public constructor(
    private readonly runs: RunsService,
    private readonly workspaces: WorkspaceService,
    private readonly control: RunsControl,
    private readonly artifacts: RunsArtifacts,
  ) {}
  @Post()
  @HttpCode(202)
  public async create(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ id: string }> {
    const parsed = RunCreateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues);
    const context = await this.context(request, parsed.data.workspaceId);
    const run = await this.runs.create(
      context,
      parsed.data.channelBriefId,
      parsed.data.idempotencyKey,
      parsed.data.approvedMaxMinor,
    );
    // Durable mode writes the wake in the creation transaction; Redis mode uses worker recovery.
    return { id: run.id };
  }
  @Get(":id")
  public async get(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Query("workspaceId") workspaceId: string,
  ): Promise<unknown> {
    return this.runs.detail(await this.context(request, workspaceId), this.id(id));
  }
  @Get(":id/progress")
  @Header("Cache-Control", "private, no-store")
  public async progress(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Query("workspaceId") workspaceId: string,
  ): Promise<RunProgressProbe> {
    const context = await this.context(request, workspaceId);
    const run = await this.runs.store.get(context, this.id(id));
    return {
      revision: run.revision,
      // Quiet runs can still receive settlements or owner actions. Poll more
      // slowly rather than incorrectly treating every stopped run as immutable.
      quiet:
        !!run.pauseReason ||
        !["PLANNING", "SCRIPTING", "SHOT_PLANNING", "GENERATING", "ASSEMBLING", "CRITIC"].includes(
          run.state,
        ),
    };
  }
  @Sse(":id/events")
  public async events(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Query("workspaceId") workspaceId: string,
    @Headers("last-event-id") last: string | undefined,
    @Query("after") after: string | undefined,
  ): Promise<Observable<MessageEvent>> {
    const context = await this.context(request, workspaceId);
    await this.runs.store.get(context, this.id(id));
    const value = last ?? after ?? "0";
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw new BadRequestException("Invalid event sequence");
    if (!this.runs.events) throw new NotFoundException("Event transport not configured");
    return this.runs.events.stream(context, id, Number(value));
  }
  @Post(":id/approve")
  public async approve(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Query("workspaceId") workspaceId: string,
  ): Promise<void> {
    await this.control.approve(await this.context(request, workspaceId), this.id(id));
  }
  @Post(":id/reedit")
  public async reedit(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Query("workspaceId") workspaceId: string,
  ): Promise<void> {
    await this.control.reedit(await this.context(request, workspaceId), this.id(id));
  }
  @Post(":id/resume")
  public async resume(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Query("workspaceId") workspaceId: string,
    @Body() body?: unknown,
  ): Promise<void> {
    const parsed = z
      .strictObject({ reuseSavedNarration: z.literal(true).optional() })
      .safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException(parsed.error.issues);
    await this.control.resume(
      await this.context(request, workspaceId),
      this.id(id),
      parsed.data.reuseSavedNarration,
    );
  }
  @Post(":id/cancel")
  public async cancel(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Query("workspaceId") workspaceId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ pending: true } | void> {
    const pending = await this.control.cancel(
      await this.context(request, workspaceId),
      this.id(id),
    );
    if (pending) {
      response.status(202);
      return { pending: true };
    }
  }
  @Post(":id/steps/:stepId/abandon")
  public async abandon(
    @Body() body: unknown,
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Param("stepId") stepId: string,
    @Query("workspaceId") workspaceId: string,
  ): Promise<void> {
    const resolution = z
      .object({ confirmedTerminalText: z.literal(true).optional() })
      .strict()
      .safeParse(body ?? {});
    if (!resolution.success) throw new BadRequestException("Invalid abandon confirmation");
    if (resolution.data.confirmedTerminalText)
      return this.control.abandonTerminalText(
        await this.context(request, workspaceId),
        this.id(id),
        this.id(stepId),
      );
    await this.control.abandon(
      await this.context(request, workspaceId),
      this.id(id),
      this.id(stepId),
    );
  }
  @Post(":id/steps/:stepId/probe-director")
  @HttpCode(204)
  public async probeDirector(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Param("stepId") stepId: string,
    @Query("workspaceId") workspaceId: string,
  ): Promise<void> {
    if (!this.runs.probeHeldDirector)
      throw new NotFoundException("Director recovery is unavailable");
    await this.runs.probeHeldDirector(
      await this.context(request, workspaceId),
      this.id(id),
      this.id(stepId),
    );
  }
  @Post(":id/steps/:stepId/reask")
  @HttpCode(204)
  public async reaskText(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Param("stepId") stepId: string,
    @Query("workspaceId") workspaceId: string,
  ): Promise<void> {
    await reaskTextAttempt(
      this.runs,
      await this.context(request, workspaceId),
      this.id(id),
      this.id(stepId),
    );
  }

  @Post(":id/steps/:stepId/text-evidence")
  @HttpCode(204)
  public async recordTextEvidence(
    @Body() body: unknown,
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Param("stepId") stepId: string,
    @Query("workspaceId") workspaceId: string,
  ): Promise<void> {
    const parsed = RecoveredTextEvidenceSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException("Invalid text receipt evidence");
    await attachRecoveredTextEvidence(
      this.runs,
      await this.context(request, workspaceId),
      this.id(id),
      this.id(stepId),
      parsed.data,
    );
  }
  @Post(":id/reshoot/:ordinal")
  public async reshoot(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Param("ordinal") ordinal: string,
    @Query("workspaceId") workspaceId: string,
    @Query("sourceStepId") sourceStepId: string,
  ): Promise<{ stepId: string | null }> {
    const number = Number(ordinal);
    if (!Number.isSafeInteger(number) || number < 0)
      throw new BadRequestException("Invalid shot ordinal");
    return {
      stepId: await this.control.reshoot(
        await this.context(request, workspaceId),
        this.id(id),
        number,
        this.id(sourceStepId),
      ),
    };
  }
  @Get(":id/artifacts/:stepId/:checksum")
  public async content(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Param("stepId") stepId: string,
    @Param("checksum") checksum: string,
    @Query() query: Record<string, string>,
    @Res() response: Response,
  ): Promise<void> {
    const context = await this.context(request, query.workspaceId);
    const abort = new AbortController();
    const cancel = (): void => abort.abort();
    const options = {
      signal: abort.signal,
      allowStorageRedirect: true,
      head: request.method === "HEAD",
      rangeHeader: singleHeaderValue(request.headers.range),
      ifRangeHeader: singleHeaderValue(request.headers["if-range"]),
    };
    const release = await claimMediaDelivery(response);
    response.once("close", cancel);
    if (response.destroyed) cancel();
    try {
      const media = await this.artifacts.get(
        context,
        this.id(id),
        this.id(stepId),
        checksum,
        Number(query.expires),
        query.signature ?? "",
        options,
      );
      if (media.redirectUrl) {
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("Location", media.redirectUrl);
        response.status(307).end();
        return;
      }
      const content = {
        ...media,
        mediaType: media.contentType,
        filename: defaultContentFilename(media.contentType, "run-artifact"),
        checksumSha256: checksum,
        cacheControl: "private, no-store",
      };
      if (media.file) await sendLargeLegacyArtifact(response, content, options, media.file);
      else sendMediaContent(response, content, options);
    } catch (error) {
      release();
      throw error;
    } finally {
      response.off("close", cancel);
      if (response.destroyed) release();
    }
  }
  private id(value: unknown): string {
    const parsed = z.uuid().safeParse(value);
    if (!parsed.success) throw new BadRequestException("Invalid UUID");
    return parsed.data;
  }
  private async context(request: AuthenticatedRequest, workspaceId: unknown): Promise<Context> {
    return this.workspaces.context(request.principal.userId, this.id(workspaceId));
  }
}
