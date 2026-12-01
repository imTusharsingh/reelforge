"use client";
import { useEffect, useRef, useState, type FormEvent, type JSX } from "react";
import {
  defaultBudgetPolicy,
  type BriefInput,
} from "../../../../packages/contracts/src/channel-brief";
import {
  AudienceFields,
  CadenceFields,
  ConfirmationFields,
  WizardActions,
  WizardProgress,
  StepLegend,
} from "./onboarding-fields";
import { useWizardLocation } from "./wizard-location";
import { BudgetPolicySchema } from "../../../../packages/contracts/src/foundations";
import { Alert, Panel, StateMessage } from "../../components/ui/primitives";
import { BrandLogo } from "../../components/brand-logo";
import { StudioLink } from "../../components/studio-link";
import type { Workspace } from "../../lib/api";
import { useGenerationKeys } from "../../components/studio-resources";
import { GenerationKeyNotice } from "./generation-keys";
import { GenerationKeyRequiredError, UnsupportedNarrationLanguageError } from "./client";

import {
  submissionCheckpoint,
  SubmissionCheckpointError,
  type Progress,
  type SetupAction,
  type PendingSetup,
} from "./wizard-attempt";
import { submitSetup } from "./wizard-submission";
import { WizardInputSchema, channelNameLimit, type WizardInput } from "./wizard-input";

const audienceStep = WizardInputSchema.omit({ voiceId: true, cadence: true });
const cadenceStep = WizardInputSchema.pick({ voiceId: true, cadence: true });
const normalizedLanguage = (language: string): string => language.trim().toLowerCase();

export function Onboarding({
  onComplete,
  workspace,
}: {
  workspace?: Workspace | undefined;
  onComplete?: ((workspace: Workspace) => void) | undefined;
}): JSX.Element {
  const state = useOnboardingState({ onComplete, workspace });
  return <OnboardingView {...state} />;
}
type OnboardingState = {
  workspace: Workspace | undefined;
  input: WizardInput;
  setInput: (value: WizardInput) => void;
  busy: boolean;
  pending: PendingSetup | undefined;
  error: string;
  languageError: string;
  queued: boolean;
  createdOnly: boolean;
  budget: BriefInput["budgetPolicy"];
  setBudget: (policy: BriefInput["budgetPolicy"]) => void;
  attempted: boolean;
  progress: import("react").RefObject<Progress>;
  step: number;
  back: () => void;
  submit: (event: FormEvent) => Promise<void>;
};
function initialInput(): WizardInput {
  return {
    channelName: "",
    niche: "",
    audience: "",
    language: "English",
    voiceId: "Kore",
    cadence: {
      shortsPerDay: 1,
      localTime: "18:00",
      timezone: Intl.DateTimeFormat()
        .resolvedOptions()
        .timeZone.replace("Asia/Calcutta", "Asia/Kolkata"),
    },
  };
}
function useOnboardingDraft(): Pick<OnboardingState, "input" | "setInput" | "languageError"> & {
  setLanguageError: (message: string) => void;
} {
  const [input, setInput] = useState(initialInput);
  const [languageError, setLanguageError] = useState("");
  return {
    input,
    languageError,
    setLanguageError,
    setInput: (next): void => {
      if (next.language !== input.language) setLanguageError("");
      setInput(next);
    },
  };
}
function useOnboardingState({
  onComplete,
  workspace,
}: {
  workspace?: Workspace | undefined;
  onComplete?: ((workspace: Workspace) => void) | undefined;
}): OnboardingState {
  const { setLanguageError, ...draft } = useOnboardingDraft();
  const [budget, setBudget] = useState<BriefInput["budgetPolicy"]>(defaultBudgetPolicy);
  const [attempted, setAttempted] = useState(false);
  const { step, setStep } = useWizardLocation(
    workspace?.id,
    draft.input,
    draft.setInput,
    budget,
    setBudget,
  );
  const progress = useRef<Progress>({ key: "", ...(workspace ? { workspace } : {}) });
  const { busy, pending, error, queued, createdOnly, finish, setError } = useSetupSubmission(
    progress,
    budget,
    workspace?.id,
    onComplete,
    (message) => {
      setLanguageError(message);
      setStep(0);
    },
  );
  const submit = wizardSubmit({
    input: draft.input,
    step,
    progress,
    budget,
    busy,
    queued,
    finish,
    setStep,
    setLanguageError,
    setError,
    setAttempted,
  });
  return {
    ...draft,
    workspace,
    budget,
    setBudget,
    attempted,
    createdOnly,
    busy,
    pending,
    error,
    queued,
    progress,
    step,
    back: () => setStep(step - 1),
    submit,
  };
}
function useSetupSubmission(
  progress: OnboardingState["progress"],
  budget: OnboardingState["budget"],
  scope: string | undefined,
  onComplete: ((workspace: Workspace) => void) | undefined,
  repair: (message: string) => void,
): Pick<OnboardingState, "busy" | "pending" | "error" | "queued" | "createdOnly"> &
  Pick<SubmitState, "finish" | "setError"> {
  const [pending, setPending] = useState<PendingSetup>();
  const inFlight = useRef(false);
  const { restoring, completed, setCompleted } = useRestoredSubmission(progress, scope);
  const [error, setError] = useState("");
  const finish = async (input: WizardInput, queue: boolean): Promise<void> => {
    if (inFlight.current || restoring) return;
    inFlight.current = true;
    setPending({ action: queue ? "queue" : "create", checkpointAction: progress.current.action });
    try {
      const workspace = await submitSetup(input, progress.current, budget, queue, scope);
      setCompleted(progress.current.action);
      onComplete?.(workspace);
    } catch (error) {
      if (error instanceof UnsupportedNarrationLanguageError) {
        repair(error.message);
      } else if (
        error instanceof SubmissionCheckpointError ||
        error instanceof GenerationKeyRequiredError
      ) {
        setError(error.message);
      } else {
        setError(
          "Setup could not finish. Retry to continue with the saved channel and Brief. The first run service may still be unavailable.",
        );
      }
    } finally {
      inFlight.current = false;
      setPending(undefined);
    }
  };
  return {
    busy: !!pending || restoring,
    pending,
    error,
    queued: completed !== undefined,
    createdOnly: completed === "create",
    finish,
    setError,
  };
}
function useRestoredSubmission(
  progress: OnboardingState["progress"],
  scope: string | undefined,
): {
  restoring: boolean;
  completed: SetupAction | undefined;
  setCompleted: (action: SetupAction | undefined) => void;
} {
  const [restoring, setRestoring] = useState(true);
  const [completed, setCompleted] = useState<SetupAction>();
  useEffect(() => {
    let active = true;
    const restored = { ...progress.current };
    void submissionCheckpoint(restored, scope)
      .then(() => {
        if (!active) return;
        progress.current = restored;
        if (restored.completed) setCompleted(restored.action);
      })
      .catch(() => undefined) // Confirm rechecks before sending anything and can report the error.
      .finally(() => {
        if (active) setRestoring(false);
      });
    return (): void => {
      active = false;
    };
  }, [progress, scope]);
  return { restoring, completed, setCompleted };
}
function stepError(
  step: number,
  { channelName, niche, audience, language, voiceId, cadence }: WizardInput,
  progress: Progress,
): { language: boolean; message: string } | undefined {
  const result =
    step === 0
      ? audienceStep.safeParse({ channelName, niche, audience, language })
      : cadenceStep.safeParse({ voiceId, cadence });
  if (!result.success) {
    if (result.error.issues.some((issue) => issue.path[0] === "language"))
      return { language: true, message: "Enter a narration language." };
    if (result.error.issues.some((issue) => issue.path[0] === "channelName"))
      return {
        language: false,
        message: `Enter a channel name (up to ${channelNameLimit} characters).`,
      };
    return {
      language: false,
      message:
        step === 0
          ? "Enter a niche and audience (up to 200 characters each)."
          : "Check your voice and publishing time.",
    };
  }
  if (
    step === 0 &&
    progress.needsLanguageRepair &&
    progress.brief &&
    normalizedLanguage(progress.brief.languages.narration) === normalizedLanguage(language)
  )
    return { language: true, message: new UnsupportedNarrationLanguageError().message };
}
function OnboardingView({ error, queued, createdOnly, ...form }: OnboardingState): JSX.Element {
  if (queued)
    return (
      <StateMessage
        kind="success"
        description={
          createdOnly ? "Your channel and Brief are saved." : "Your first Short is queued."
        }
        action={<StudioLink href="/">Open studio</StudioLink>}
      />
    );

  return (
    <Panel className="rf-wizard" aria-labelledby="onboarding-title">
      <BrandLogo />
      <h1 id="onboarding-title">Create a Channel Brief</h1>
      <WizardProgress step={form.step} />
      {error && (
        <Alert tone="danger" title="Setup needs attention">
          {error}
        </Alert>
      )}
      {form.progress.current.needsLanguageRepair && (
        <p>Your channel is saved. Correct the language here to try the first Short again.</p>
      )}
      <OnboardingForm {...form} />
    </Panel>
  );
}

function OnboardingForm({
  workspace,
  input,
  setInput,
  busy,
  pending,
  languageError,
  budget,
  setBudget,
  attempted,
  progress,
  step,
  back,
  submit,
}: Omit<OnboardingState, "error" | "queued" | "createdOnly">): JSX.Element {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (step === 0 && languageError)
      form.current?.querySelector<HTMLElement>("#setup-language")?.focus();
  }, [step, languageError]);
  const keys = useGenerationKeys(step === 2 ? workspace?.id : undefined);
  const canQueue = !!workspace && keys.ready;
  const retrying = progress.current.action === "queue";
  const editingLocked = !!progress.current.channelId && !progress.current.needsLanguageRepair;
  return (
    <form noValidate ref={form} onSubmit={submit} className="rf-form">
      <fieldset key={step} disabled={busy || editingLocked}>
        <StepLegend step={step} />
        {step === 0 && (
          <AudienceFields
            input={input}
            setInput={setInput}
            languageError={languageError}
            attempted={attempted}
            namesNewWorkspace={!workspace && !progress.current.workspaceId}
            channelCreated={!!progress.current.channelId}
          />
        )}
        {step === 1 && <CadenceFields input={input} setInput={setInput} />}
        {step === 2 && <ConfirmationFields {...{ input, budget, setBudget }} />}
      </fieldset>
      {step === 2 && (
        <GenerationKeyNotice
          keys={keys}
          owner={workspace?.role === "OWNER"}
          newWorkspace={!workspace}
        />
      )}
      <WizardActions
        {...{ step, busy, pending, editingLocked, progress, back }}
        canQueue={retrying || canQueue}
      />
    </form>
  );
}

type SubmitState = Pick<
  OnboardingState,
  "input" | "step" | "progress" | "budget" | "busy" | "queued"
> & {
  finish: (input: WizardInput, queue: boolean) => Promise<void>;
  setStep: (value: number) => void;
  setLanguageError: (value: string) => void;
  setError: (value: string) => void;
  setAttempted: (value: boolean) => void;
};
function wizardSubmit({
  input,
  step,
  progress,
  budget,
  busy,
  queued,
  finish,
  setStep,
  setLanguageError,
  setError,
  setAttempted,
}: SubmitState): OnboardingState["submit"] {
  return async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || queued) return;
    setError("");
    if (step < 2) {
      setAttempted(true);
      const issue = stepError(step, input, progress.current);
      if (issue?.language) setLanguageError(issue.message);
      else if (issue) setError(issue.message);
      else {
        setAttempted(false);
        setStep(step + 1);
      }
      return;
    }
    const validated = WizardInputSchema.safeParse(input);
    if (!validated.success) {
      setError(validated.error.issues.map((issue) => issue.message).join(" "));
      return;
    }
    if (!BudgetPolicySchema.safeParse(budget).success) {
      setError("Enter positive caps and keep the target within the per-Short cap.");
      return;
    }
    const queue = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "queue";
    await finish(validated.data, queue);
  };
}
