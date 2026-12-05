import { claimMediaDelivery } from "./delivery-admission.js";
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { AuthGuard, type AuthenticatedRequest } from "../identity/auth.guard.js";
import { WorkspaceService } from "../workspace/workspace.service.js";
import { AssetService } from "./asset.service.js";
import type { AssetReferenceRequest } from "./asset.types.js";
import {
  parseDownloadQuery,
  parsePositiveInteger,
  sendMediaContent,
  singleHeaderValue,
} from "./content-delivery.js";
import {
  configuredMaxAssetBytes,
  decodeBase64Upload,
  requireNonEmptyString,
  validateRights,
} from "./asset.validation.js";

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new BadRequestException("Asset body must be an object");
  return body as Record<string, unknown>;
}

@Controller("workspaces/:workspaceId/assets")
@UseGuards(AuthGuard)
export class AssetController {
  public constructor(
    private readonly assets: AssetService,
    private readonly workspaces: WorkspaceService,
  ) {}

  private context(
    request: AuthenticatedRequest,
    workspaceId: string,
  ): ReturnType<WorkspaceService["context"]> {
    return this.workspaces.context(request.principal.userId, workspaceId);
  }

  @Get() public async list(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
  ): Promise<unknown> {
    return this.assets.list(await this.context(request, workspaceId));
  }

  @Post() public async upload(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    const input = bodyObject(body);
    const maxBytes = configuredMaxAssetBytes();
    return this.assets.upload(await this.context(request, workspaceId), {
      body: decodeBase64Upload(input.contentBase64, maxBytes),
      declaredMediaType: requireNonEmptyString(input.mediaType, "mediaType"),
      filename: requireNonEmptyString(input.filename, "filename"),
      rights: validateRights(input.rights),
    });
  }

  @Post("references/resolve") public async resolve(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    const references = bodyObject(body).references;
    if (!Array.isArray(references)) throw new BadRequestException("references must be an array");
    return this.assets.resolveReferences(
      await this.context(request, workspaceId),
      references as AssetReferenceRequest[],
    );
  }

  @Get(":assetId") public async get(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Param("assetId") assetId: string,
  ): Promise<unknown> {
    return this.assets.get(await this.context(request, workspaceId), assetId);
  }

  @Get(":assetId/versions") public async versions(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Param("assetId") assetId: string,
  ): Promise<unknown> {
    return this.assets.listVersions(await this.context(request, workspaceId), assetId);
  }

  @Post(":assetId/versions") public async uploadVersion(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Param("assetId") assetId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    const input = bodyObject(body);
    const maxBytes = configuredMaxAssetBytes();
    return this.assets.uploadVersion(await this.context(request, workspaceId), assetId, {
      body: decodeBase64Upload(input.contentBase64, maxBytes),
      declaredMediaType: requireNonEmptyString(input.mediaType, "mediaType"),
      filename: requireNonEmptyString(input.filename, "filename"),
      rights: validateRights(input.rights),
    });
  }

  @Get(":assetId/usage") public async usage(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Param("assetId") assetId: string,
  ): Promise<unknown> {
    return this.assets.listUsage(await this.context(request, workspaceId), assetId);
  }

  @Get(":assetId/versions/:version/content")
  public async retiredContent(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Param("assetId") assetId: string,
    @Param("version") version: string,
    @Res() response: Response,
  ): Promise<void> {
    const context = await this.context(request, workspaceId);
    await this.assets.getVersion(context, assetId, parsePositiveInteger(version, "version"));
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Clear-Site-Data", '"cache"');
    response.status(410).end();
  }

  @Get(":assetId/versions/:version/content-v2") public async content(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Param("assetId") assetId: string,
    @Param("version") version: string,
    @Query("download") downloadQuery: unknown,
    @Res() response: Response,
  ): Promise<void> {
    const context = await this.context(request, workspaceId);
    const download = parseDownloadQuery(downloadQuery);
    const abort = new AbortController();
    const cancel = (): void => abort.abort();
    const options = {
      download,
      signal: abort.signal,
      head: request.method === "HEAD",
      rangeHeader: singleHeaderValue(request.headers.range),
      ifRangeHeader: singleHeaderValue(request.headers["if-range"]),
    };
    const release = await claimMediaDelivery(response);
    response.once("close", cancel);
    if (response.destroyed) cancel();
    try {
      const content = await this.assets.getContent(
        context,
        assetId,
        parsePositiveInteger(version, "version"),
        options,
      );
      sendMediaContent(response, content, options);
    } catch (error) {
      release();
      throw error;
    } finally {
      response.off("close", cancel);
      if (response.destroyed) release();
    }
  }
}
