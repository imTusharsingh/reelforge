import type { JSX } from "react";
import type { TimelineDetail } from "./client";
import { StudioLink } from "../../components/studio-link";
import { Badge, Button, Card } from "../../components/ui/primitives";
import { finalMedia, isMediaToolHold } from "./view-model";

const stages = [
  [["PLANNING", "SCRIPTING", "SHOT_PLANNING"], "Plan"],
  [["GENERATING", "ASSEMBLING", "CRITIC"], "Make"],
  [["AWAITING_APPROVAL"], "Review"],
  [["SCHEDULED", "PUBLISHED", "LEARNING"], "Publish"],
] as const;

const status = {
  PLANNING: ["Planning your Short", "ReelFurnace is turning your brief into a video plan."],
  SCRIPTING: [
    "Writing the script",
    "ReelFurnace is drafting the narration and checking that captions fit.",
  ],
  SHOT_PLANNING: [
    "Preparing the storyboard",
    "ReelFurnace checks that narration fits before generating clips.",
  ],
  GENERATING: ["Making the clips", "You can browse the storyboard as shots become available."],
  ASSEMBLING: [
    "Putting it together",
    "ReelFurnace is combining the clips, narration, music, and captions.",
  ],
  CRITIC: [
    "Checking the video",
    "ReelFurnace checks the rendered Short before asking for your approval.",
  ],
  AWAITING_APPROVAL: [
    "Ready to review",
    "Watch the finished Short and decide whether it’s ready for publishing.",
  ],
  SCHEDULED: [
    "In the publishing queue",
    "Your Short has been approved. Check publishing for its schedule.",
  ],
  PUBLISHED: ["Short published", "You can revisit the finished video and its review."],
  LEARNING: ["Short published", "ReelFurnace is collecting results from your published Short."],
  PAUSED_BUDGET: [
    "Paused for budget",
    "Review the spending breakdown before deciding how to proceed.",
  ],
  NEEDS_HUMAN: [
    "Your input is needed",
    "Read the notice on this page to see what needs attention.",
  ],
  FAILED: ["The Short stopped", "Review the notice or technical attempts to see what went wrong."],
  CANCELED: ["Run canceled", "No more generation is scheduled for this Short."],
} as const;

export function RunNextStep({
  detail,
  editable,
  busy,
  approve,
}: {
  detail: TimelineDetail;
  editable: boolean;
  busy: boolean;
  approve: () => void;
}): JSX.Element {
  const { state, pauseReason, id, effectiveAutonomy } = detail.run;
  const halted = pauseReason !== null && pauseReason !== "PUBLISH_DRY_RUN";
  const waiting =
    !halted &&
    effectiveAutonomy === "L1" &&
    detail.steps.some((step) => step.key === state && step.state === "WAITING_APPROVAL");
  const [title, description] = nextStepCopy(detail, editable, halted, waiting);
  const waitingForDecision = state === "AWAITING_APPROVAL" && pauseReason !== "HUMAN_REJECTED";
  const canWatch = Boolean(finalMedia(detail).video);
  return (
    <Card className="rf-stack rf-run-next" aria-label="Next step">
      <RunPhases detail={detail} />
      <div className="rf-toolbar">
        <div>
          <h2>{title}</h2>
          <p>{description}</p>
        </div>
        {waiting && editable ? (
          <Button loading={busy} onClick={approve}>
            Approve stage
          </Button>
        ) : waitingForDecision || canWatch ? (
          <StudioLink className="rf-button rf-button--primary" href={`/runs/${id}/review`}>
            {waitingForDecision ? (editable ? "Review & approve" : "Open review") : "Watch Short"}
          </StudioLink>
        ) : null}
      </div>
    </Card>
  );
}

function nextStepCopy(
  detail: TimelineDetail,
  editable: boolean,
  halted: boolean,
  waiting: boolean,
): readonly [string, string] {
  const { state, pauseReason } = detail.run;
  const initial: readonly [string, string] =
    state === "SCHEDULED" && detail.run.publishingSlotReserved === false
      ? [
          "Approved, awaiting a slot",
          "A publishing time has not been reserved. Check Publishing for the schedule.",
        ]
      : status[state];
  if (isMediaToolHold(detail.run))
    return [
      "Paused for media check",
      "The server couldn’t verify its media tools. Resume this Short after the tools are working.",
    ];
  if (pauseReason === "PUBLISH_DRY_RUN")
    return ["Publishing was simulated", "Nothing was posted to a connected account."];
  if (pauseReason === "HUMAN_REJECTED") return ["Short rejected", "This Short won’t be published."];
  if (halted && !["FAILED", "CANCELED", "PAUSED_BUDGET"].includes(state))
    return ["Run paused", "Read the notice on this page to see what needs attention."];
  if (waiting)
    return [
      "Ready for stage approval",
      editable
        ? "Approve this stage when you’re ready to continue."
        : "A workspace editor needs to approve this stage.",
    ];

  return initial;
}

function RunPhases({ detail }: { detail: TimelineDetail }): JSX.Element {
  const active = stages.findIndex(([keys]) =>
    (keys as readonly string[]).includes(detail.run.state),
  );
  const done = new Set(detail.completedStages);
  return (
    <ol className="rf-run-phases" aria-label="Short production phases">
      {stages.map(([keys, label], index) => {
        const complete = keys.every((key) => done.has(key));
        return (
          <li key={label} aria-current={index === active ? "step" : undefined}>
            <Badge tone={complete ? "success" : index === active ? "info" : "neutral"}>
              {complete ? "✓ " : `${index + 1}. `}
              {label === "Publish" && detail.run.pauseReason === "PUBLISH_DRY_RUN"
                ? "Simulate upload"
                : label}
            </Badge>
          </li>
        );
      })}
    </ol>
  );
}
