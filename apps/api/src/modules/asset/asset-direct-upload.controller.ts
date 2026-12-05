import { BadRequestException, Body, Controller, Param, Post, Req, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { AuthGuard, type AuthenticatedRequest } from "../identity/auth.guard.js";
import { WorkspaceService } from "../workspace/workspace.service.js";
import { AssetDirectUploadService } from "./asset-direct-upload.service.js";

const upload = z.strictObject({
  mediaType: z.string().min(1).max(200),
  filename: z.string().min(1).max(200),
  byteSize: z.int().positive(),
  checksumSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  rights: z.strictObject({
    ownership: z.literal("USER_UPLOADED"),
    rightsHolder: z.string().max(500),
    licenseType: z.string().max(200),
    licenseTerms: z.string().max(4000).optional(),
    rightsAttested: z.literal(true),
  }),
});

@Controller("workspaces/:workspaceId/assets/direct-uploads")
@UseGuards(AuthGuard)
export class AssetDirectUploadController {
  public constructor(
    private readonly assets: AssetDirectUploadService,
    private readonly workspaces: WorkspaceService,
  ) {}

  @Post()
  public async prepare(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Body() input: unknown,
  ): ReturnType<AssetDirectUploadService["prepare"]> {
    const parsed = upload.safeParse(input);
    if (!parsed.success) throw new BadRequestException("Invalid upload metadata");
    const { mediaType, ...metadata } = parsed.data;
    return this.assets.prepare(
      await this.workspaces.context(request.principal.userId, workspaceId),
      {
        ...metadata,
        declaredMediaType: mediaType,
      },
    );
  }

  @Post(":id/complete")
  public async complete(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Param("id") id: string,
  ): ReturnType<AssetDirectUploadService["complete"]> {
    return this.assets.complete(
      await this.workspaces.context(request.principal.userId, workspaceId),
      id,
    );
  }
}
