import { RunOutputs } from "../orchestration/video-run.outputs.js";
import { Module } from "@nestjs/common";
import { IdentityModule } from "../identity/identity.module.js";
import { WorkspaceModule } from "../workspace/workspace.module.js";
import { AssetModule } from "../asset/asset.module.js";
import { EmergencyStopModule } from "../admin/emergency-stop.module.js";
import { ProvidersModule } from "../openai/providers.module.js";
import { UsageBudgetModule } from "../usage-budget/usage-budget.module.js";
import { RunPaidCalls } from "../usage-budget/run-paid.js";
import { RunGeneration } from "../orchestration/video-run.generation.js";
import { RunFallback } from "../orchestration/video-run.fallback.js";
import { RunPlanning } from "../orchestration/video-run.planning.js";
import { VideoRunEngine } from "../orchestration/video-run.engine.js";
import { RunsStore } from "./runs.store.js";
import { RunsService } from "./runs.service.js";
import { RunsBoundary } from "./runs.boundary.js";
import { RunsArtifacts } from "./runs.artifacts.js";
import { RunsControl } from "./runs.control.js";
import { RunsController } from "./runs.controller.js";
import { WorkspaceRunsController } from "./workspace-runs.controller.js";
import { readWakeConfig } from "./wake/wake-config.js";
import { WakeQueue } from "./wake/wake-queue.js";
import { RunsQueue } from "./runs.queue.js";
import { RunsEvents } from "./runs.events.js";

@Module({
  imports: [
    IdentityModule,
    WorkspaceModule,
    AssetModule,
    EmergencyStopModule,
    UsageBudgetModule,
    ProvidersModule,
  ],
  controllers: [RunsController, WorkspaceRunsController],
  providers: [
    RunsStore,
    RunsService,
    RunsBoundary,
    RunsArtifacts,
    RunsControl,
    RunPaidCalls,
    RunOutputs,
    RunGeneration,
    RunFallback,
    RunPlanning,
    VideoRunEngine,
    { provide: "VIDEO_RUN_RUNTIME", useExisting: VideoRunEngine },
  ],
  exports: [RunsService, "VIDEO_RUN_RUNTIME"],
})
export class RunsModule {
  public constructor(private readonly runs: RunsService) {}
  public onModuleInit(): void {
    const url = process.env.REDIS_URL?.trim();
    const backend = process.env.RUN_QUEUE_BACKEND ?? "redis";
    if (backend === "outbox") {
      if (url) throw new Error("Outbox mode cannot run alongside the Redis queue");
      readWakeConfig();
      this.runs.store.useWakeOutbox = true;
      this.runs.queue = new WakeQueue(this.runs.store.db);
    } else if (backend !== "redis") throw new Error("Unknown run queue backend");
    else if (url) this.runs.queue = new RunsQueue(url);
    this.runs.events = new RunsEvents(this.runs.store, url);
  }
  public async onModuleDestroy(): Promise<void> {
    await Promise.all([this.runs.queue?.close(), this.runs.events?.close()]);
  }
}
