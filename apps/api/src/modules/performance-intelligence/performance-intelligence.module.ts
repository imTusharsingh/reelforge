import { ProviderKeyUnavailable, ProviderKeys } from "../openai/provider-keys.js";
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
import { GeminiInsightReportLlm } from "../openai/gemini.legacy.js";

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
          const key = await keys.insightKey(context).catch((error: unknown) => {
            if (error instanceof ProviderKeyUnavailable) return undefined;
            throw error;
          });
          const model = process.env.GEMINI_TEXT_MODEL?.trim();
          return key && model
            ? new GeminiInsightReportLlm(key, model)
            : new NotConfiguredInsightReportLlm();
        },
    },
  ],
  exports: [PerformanceIntelligenceService],
})
export class PerformanceIntelligenceModule {}
