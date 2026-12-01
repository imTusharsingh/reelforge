import { ProviderKeys } from "../openai/provider-keys.js";
import { WorkspaceModels } from "../openai/workspace-models.js";
import { ProvidersModule } from "../openai/providers.module.js";
import { Module } from "@nestjs/common";
import { AnalyticsModule } from "../analytics/analytics.module.js";
import { IdentityModule } from "../identity/identity.module.js";
import { PublishingModule } from "../publishing/publishing.module.js";
import { WorkspaceModule } from "../workspace/workspace.module.js";
import { UsageBudgetModule } from "../usage-budget/usage-budget.module.js";
import { PerformanceIntelligenceController } from "./performance-intelligence.controller.js";
import { PerformanceIntelligenceService } from "./performance-intelligence.service.js";
import { INSIGHT_REPORT_LLM } from "./performance-intelligence.tokens.js";
import { workspaceInsightLlm } from "./performance-intelligence.provider.js";

@Module({
  imports: [
    IdentityModule,
    WorkspaceModule,
    AnalyticsModule,
    PublishingModule,
    UsageBudgetModule,
    ProvidersModule,
  ],
  controllers: [PerformanceIntelligenceController],
  providers: [
    PerformanceIntelligenceService,
    {
      provide: INSIGHT_REPORT_LLM,
      inject: [ProviderKeys, WorkspaceModels],
      useFactory: workspaceInsightLlm,
    },
  ],
  exports: [PerformanceIntelligenceService],
})
export class PerformanceIntelligenceModule {}
