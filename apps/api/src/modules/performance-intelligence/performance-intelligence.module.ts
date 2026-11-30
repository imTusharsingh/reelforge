import { ProviderKeys } from "../openai/provider-keys.js";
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
import {
  NotConfiguredInsightReportLlm,
  type InsightReportLlmFactory,
} from "./performance-intelligence.ports.js";
import { OpenAiInsightReportLlm, openAiRuntimeConfig } from "../openai/openai.adapters.js";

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
      inject: [ProviderKeys],
      useFactory:
        (keys: ProviderKeys): InsightReportLlmFactory =>
        async (context) => {
          const config = openAiRuntimeConfig(process.env, await keys.insightKey(context));
          return config.key === undefined || !config.textFallbackEnabled
            ? new NotConfiguredInsightReportLlm()
            : new OpenAiInsightReportLlm(config.key, config.textModel, fetch, config.providerId);
        },
    },
  ],
  exports: [PerformanceIntelligenceService],
})
export class PerformanceIntelligenceModule {}
