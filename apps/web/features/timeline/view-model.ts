import { PackagingSchema } from "../../../../packages/contracts/src/quality";
import { PublishingPackageSchema } from "../../../../packages/contracts/src/publishing-automation";
import {
  criticReport,
  SavedCaptionPlanDetailSchema,
  type RunDetailView,
  type RunSummary,
} from "../../../../packages/contracts/src/run-experience";
export function isPublishedRun(run: RunSummary): boolean {
  return (
    (run.state === "PUBLISHED" || run.state === "LEARNING") && run.pauseReason !== "PUBLISH_DRY_RUN"
  );
}

const reconciliationPrefix = "RECONCILE_REQUIRED";

export function needsAttention(run: RunSummary): boolean {
  if (run.pauseReason === "HUMAN_REJECTED" || run.pauseReason === "PUBLISH_DRY_RUN") return false;
  if (run.state === "CANCELED") return run.pauseReason?.startsWith(reconciliationPrefix) ?? false;
  if (["PUBLISHED", "LEARNING"].includes(run.state)) return false;
  return (
    run.pauseReason !== null ||
    ["AWAITING_APPROVAL", "CRITIC", "PAUSED_BUDGET", "NEEDS_HUMAN", "FAILED"].includes(run.state)
  );
}

export function pauseLabel(reason: string): string {
  if (reason.startsWith(reconciliationPrefix)) {
    const context = reason.slice(reconciliationPrefix.length).replace(/^:\s*/, "").trim();
    return context
      ? `Provider reconciliation required: ${context}`
      : "Provider reconciliation required.";
  }
  return (
    (
      {
        SAVED_CAPTION_PLAN_UNUSABLE:
          "The saved caption plan can’t be used. Open the run for details.",
        MEDIA_TOOL_UNAVAILABLE:
          "The server’s media check failed. Don’t start a new Short; check the server’s media tools first.",
        MEDIA_CODEC_UNAVAILABLE:
          "FFmpeg is missing a required encoder, MP4 muxer, or subtitle filter.",
        RENDER_DURATION_UNSUPPORTED: "The saved storyboard is outside the supported video length.",
        ASSEMBLY_BUDGET_OVERRUN:
          "Final provider charges exceed the budget for delivering this Short.",
        ASSEMBLY_ARTIFACT_TOO_LARGE: "The video exceeds the 128 MiB delivery limit.",
        ASSEMBLY_SHOT_RECEIPT_MISSING: "A shot is missing its playable video receipt.",
        ASSEMBLY_MANIFEST_INVALID:
          "The saved assembly manifest is missing or invalid. The existing shots and their charges are preserved.",
        ASSEMBLY_INPUTS_MISSING: "The saved plan or narrator is missing.",
        RENDER_WRITER_UPGRADE_REQUIRED:
          "The cloud render image can’t read this run’s saved inputs. Deploy the handoff-v2 render writer, then resume. Saved clips and audio are kept.",
        RENDER_RECONCILIATION_REQUIRED:
          "ReelFurnace couldn’t confirm the original cloud render. Check the ECS task and its permissions. An owner can check for the original result without starting another render.",
        RENDER_SHUTDOWN_CONFIRMED:
          "The original cloud render is retired. An owner can start a replacement from the saved inputs. The replacement may incur another render charge.",
        LOCAL_RENDER_FAILED: "Local rendering failed. Check the input media and local tools.",
        LOCAL_RENDER_RETRIES_EXHAUSTED: "Local rendering stopped after two retries.",
        CAPTIONS_UNREADABLE: "The rendered captions aren’t readable. Try shorter narration.",
        NARRATION_TOO_SHORT: "Narration ends too early for the planned shots.",
        NARRATION_TOO_LONG: "The narration is too long for the planned shots.",
        NARRATION_INPUT_CHANGED:
          "Saved narration does not match the pinned Short. Start a new Short.",
        NARRATION_PACE_UNSUPPORTED: "The saved narrator pace isn’t supported.",
        NARRATION_LANGUAGE_UNSUPPORTED: "The saved narration language isn’t supported.",
        BUDGET_CAP: "Budget cap reached. Review spend before resuming.",
        PROVIDER_INVALID: "A provider returned an invalid result. Check Run usage for any charges.",
        PROVIDER_INVALID_OUTPUT:
          "A provider returned a result ReelFurnace couldn’t use. Check Run usage for any charges.",
        PROVIDER_INVALID_AUDIO:
          "The provider returned unusable audio. Open the failed audio step for its media type and byte size.",
        PROVIDER_REFUSED: "Provider refused this content. Review the prompt.",
        PUBLISHING_PACKAGE_INVALID:
          "Publishing is blocked because the approved video or its saved package is missing or invalid.",
        HUMAN_REJECTED: "You rejected this Short. Publishing is blocked.",
        EMERGENCY_STOP: "Emergency stop is active.",
      } as Record<string, string>
    )[reason] ?? reason
  );
}
export function canSettleTerminalText(run: RunSummary): boolean {
  return run.state === "FAILED" || run.state === "CANCELED";
}

export function runPauseLabel(detail: RunDetailView): string {
  const reason = detail.run.pauseReason;
  if (!reason || reason === "PUBLISH_DRY_RUN") return "";
  if (recoverableAssemblyBudgetHold(detail))
    return "Final provider charges exceed the budget. Saved work is kept. Reconcile the charges, then resume this run.";
  if (reason === "BUDGET_CAP" && detail.run.state === "SCRIPTING")
    return "Even the shortest supported cut exceeds this Short’s approved cap. Start a new Short with a shorter target or a higher cap.";
  if (reason === "BUDGET_CAP" && detail.run.state === "SHOT_PLANNING")
    return "The shot plan exceeds this Short’s approved maximum. No clips were started. Completed narration is saved.";
  if (reason.startsWith("RECONCILE_REQUIRED: provider submission outcome unknown")) {
    const step = detail.steps.find((step) => reason.includes(step.id));
    const estimate =
      step?.costMinor == null
        ? "The reservation is held"
        : `${dollars(step.costMinor)} is reserved`;
    return (
      `The provider may have billed this attempt. ${estimate} until the outcome is confirmed. Check provider billing before taking action.` +
      (step?.confirmTerminalText
        ? canSettleTerminalText(detail.run)
          ? " A workspace owner can confirm the call ended and settle the reservation."
          : " A workspace owner can request one new paid attempt within the remaining budget."
        : "")
    );
  }
  if (reason !== "SAVED_CAPTION_PLAN_UNUSABLE") return pauseLabel(reason);
  const failure = detail.steps.findLast(
    (step) => step.key === detail.run.state && step.state === "FAILED",
  );
  const error = failure?.error;
  if (error && typeof error === "object" && "code" in error && error.code === reason) {
    const parse = SavedCaptionPlanDetailSchema.safeParse("detail" in error ? error.detail : null);
    if (parse.data === "MALFORMED_PLAN") return "The saved plan is invalid. Start a new Short.";
    if (parse.data === "CAPTIONS_TOO_LONG")
      return "The captions won’t fit. Start a new Short with shorter narration.";
  }
  return "The saved caption plan can’t be used. Start a new Short.";
}

export function latestCritic(detail: RunDetailView): ReturnType<typeof criticReport> {
  const step = detail.steps
    .filter((s) => s.key === "CRITIC" && s.state === "SUCCEEDED")
    .sort((a, b) => b.attempt - a.attempt)[0];
  return criticReport(step?.output);
}
export function dollars(minor: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(minor / 100);
}

export function recoverableAssemblyBudgetHold(
  detail: Pick<RunDetailView, "run" | "steps">,
): boolean {
  return (
    detail.run.state === "ASSEMBLING" &&
    detail.run.pauseReason === "ASSEMBLY_BUDGET_OVERRUN" &&
    detail.steps.some((step) => step.key === "ASSEMBLING" && step.state === "RUNNING")
  );
}

export function recoverableRenderWriterHold(detail: Pick<RunDetailView, "run" | "steps">): boolean {
  return (
    detail.run.state === "ASSEMBLING" &&
    detail.run.pauseReason === "RENDER_WRITER_UPGRADE_REQUIRED" &&
    detail.steps.some((step) => step.key === "ASSEMBLING" && step.state === "RUNNING")
  );
}

export function isMediaToolHold(run: RunSummary): boolean {
  return run.state === "PAUSED_BUDGET" && run.pauseReason === "MEDIA_TOOL_UNAVAILABLE";
}

export function runStateLabel(run: RunSummary): string {
  if (isMediaToolHold(run)) return "Paused for media check";
  if (run.pauseReason === "PUBLISH_DRY_RUN") return "Dry run";
  if (run.pauseReason === "ASSEMBLY_BUDGET_OVERRUN") return "Budget hold";
  if (run.pauseReason === "RENDER_RECONCILIATION_REQUIRED") return "Awaiting reconciliation";
  if (run.pauseReason === "RENDER_SHUTDOWN_CONFIRMED") return "Render paused";
  if (run.pauseReason === "PUBLISHING_PACKAGE_INVALID") return "Publishing blocked";
  return run.state === "SCHEDULED" && run.publishingSlotReserved === false
    ? "Approved · awaiting slot"
    : stateLabel(run.state);
}

export function stepRunStopped(state: RunSummary["state"]): boolean {
  return state === "FAILED" || state === "CANCELED";
}

export function stateLabel(state: string): string {
  return state
    .toLowerCase()
    .replaceAll("_", " ")
    .replace(/^./, (letter) => letter.toUpperCase());
}

export function finalMedia(detail: RunDetailView): { video?: string; poster?: string } {
  const assembly = detail.steps.find((step) => step.key === "local:assembly");
  const groups = [...detail.artifactUrls].reverse();
  const hasFinal = (group: (typeof groups)[number]): boolean =>
    group.artifacts.some((item) => item.kind === "final" && item.contentType === "video/mp4");
  const current =
    groups.find((group) => group.stepId === assembly?.id && hasFinal(group)) ??
    groups.find(
      (group) =>
        hasFinal(group) &&
        !detail.steps.some(
          (step) => step.id === group.stepId && step.key.startsWith("quality:assembly-history:"),
        ),
    );
  const video = current?.artifacts.find(
    (item) => item.kind === "final" && item.contentType === "video/mp4",
  );
  const poster = current?.artifacts.find((item) => item.contentType.startsWith("image/"));
  return { ...(video && { video: video.url }), ...(poster && { poster: poster.url }) };
}

export function runMetadata(
  detail: RunDetailView,
): { title: string; description: string; tags: string[] } | null {
  const steps = [...detail.steps].sort((a, b) => b.attempt - a.attempt);
  for (const key of ["PACKAGING", "quality:packaging"]) {
    const output = steps.find((step) => step.key === key && step.state === "SUCCEEDED")?.output;
    if (!output || typeof output !== "object" || !("result" in output)) continue;
    const result = output.result;
    const published = PublishingPackageSchema.safeParse(result);
    if (published.success) return published.data;
    if (result && typeof result === "object" && "packaging" in result) {
      const packaged = PackagingSchema.safeParse(result.packaging);
      if (packaged.success) return packaged.data;
    }
  }
  return null;
}
