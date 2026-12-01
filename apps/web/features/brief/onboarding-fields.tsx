import { BudgetFields } from "./fields";
import { useEffect, useRef, type JSX } from "react";
import type { BriefInput } from "../../../../packages/contracts/src/channel-brief";
import type { PendingSetup, Progress } from "./wizard-attempt";
import { channelNameLimit, type WizardInput } from "./wizard-input";
import { Button, Field, SelectField } from "../../components/ui/primitives";
type Fields = { input: WizardInput; setInput: (value: WizardInput) => void };
export function AudienceFields({
  input,
  setInput,
  languageError,
  attempted,
  namesNewWorkspace,
  channelCreated,
}: Fields & {
  languageError: string;
  attempted: boolean;
  namesNewWorkspace: boolean;
  channelCreated: boolean;
}): JSX.Element {
  return (
    <>
      <Field
        id="setup-channel-name"
        label="Channel name"
        {...(namesNewWorkspace && { hint: "This also names your new workspace." })}
        error={attempted && !input.channelName.trim() ? "Enter a channel name." : ""}
        maxLength={channelNameLimit}
        readOnly={channelCreated}
        required
        value={input.channelName}
        onChange={(e) => setInput({ ...input, channelName: e.target.value })}
      />
      <Field
        id="setup-niche"
        error={attempted && !input.niche.trim() ? "Enter a niche." : ""}
        maxLength={200}
        label="Niche or topic"
        required
        value={input.niche}
        onChange={(e) => setInput({ ...input, niche: e.target.value })}
      />
      <Field
        id="setup-audience"
        error={attempted && !input.audience.trim() ? "Enter an audience." : ""}
        maxLength={200}
        label="Audience"
        required
        value={input.audience}
        onChange={(e) => setInput({ ...input, audience: e.target.value })}
      />
      <Field
        id="setup-language"
        label="Language"
        required
        error={languageError}
        value={input.language}
        onChange={(e) => setInput({ ...input, language: e.target.value })}
      />
    </>
  );
}

export function CadenceFields({ input, setInput }: Fields): JSX.Element {
  return (
    <>
      <SelectField
        id="setup-voice"
        label="Narrator voice"
        value={input.voiceId}
        onChange={(e) => setInput({ ...input, voiceId: e.target.value })}
      >
        {["Kore", "Puck", "Charon", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"].map((voice) => (
          <option key={voice}>{voice}</option>
        ))}
      </SelectField>
      <SelectField
        id="setup-timezone"
        label="Publishing timezone"
        value={input.cadence.timezone}
        onChange={(e) =>
          setInput({ ...input, cadence: { ...input.cadence, timezone: e.target.value } })
        }
      >
        {[
          ...new Set([
            "UTC",
            input.cadence.timezone,
            ...Intl.supportedValuesOf("timeZone").map((zone) =>
              zone.replace("Asia/Calcutta", "Asia/Kolkata"),
            ),
          ]),
        ].map((zone) => (
          <option key={zone}>{zone}</option>
        ))}
      </SelectField>
      <Field
        id="setup-cadence"
        label={`Daily publishing time (${input.cadence.timezone})`}
        type="time"
        required
        value={input.cadence.localTime}
        onChange={(e) =>
          setInput({ ...input, cadence: { ...input.cadence, localTime: e.target.value } })
        }
      />
    </>
  );
}

export function StepLegend({ step }: { step: number }): JSX.Element {
  const legend = useRef<HTMLLegendElement>(null);
  useEffect(() => {
    if (step > 0) legend.current?.focus();
  }, [step]);
  return (
    <legend ref={legend} tabIndex={-1}>
      {wizardSteps[step]}
    </legend>
  );
}

const wizardSteps = ["Audience", "Voice & cadence", "Confirm"];

export function WizardProgress({ step }: { step: number }): JSX.Element {
  return (
    <ol className="rf-wizard-steps" aria-label="Setup progress">
      {wizardSteps.map((name, index) => (
        <li key={name} aria-current={step === index ? "step" : undefined}>
          {name}
        </li>
      ))}
    </ol>
  );
}

export function WizardActions({
  step,
  busy,
  pending,
  editingLocked,
  canQueue,
  progress,
  back,
}: {
  step: number;
  busy: boolean;
  pending: PendingSetup | undefined;
  back: () => void;
  progress: { current: Pick<Progress, "action" | "brief" | "needsLanguageRepair"> };
  editingLocked: boolean;
  canQueue: boolean;
}): JSX.Element {
  const action = pending ? pending.checkpointAction : progress.current.action;
  return (
    <div className="rf-actions">
      {step > 0 && !editingLocked && (
        <Button tone="secondary" disabled={busy} onClick={back}>
          Back
        </Button>
      )}
      {step === 2 && action !== "queue" && (
        <Button
          type="submit"
          disabled={busy}
          loading={pending?.action === "create"}
          loadingLabel="Creating channel…"
        >
          Create channel
        </Button>
      )}
      {(step < 2 || action !== "create") && (
        <Button
          type="submit"
          value="queue"
          disabled={busy || (step === 2 && !canQueue)}
          tone={step === 2 ? "secondary" : "primary"}
          loading={pending?.action === "queue"}
          loadingLabel="Starting first Short…"
        >
          {step < 2
            ? "Continue"
            : progress.current.needsLanguageRepair
              ? "Save corrected Brief and start first Short"
              : action === "queue" && progress.current.brief
                ? "Retry first Short"
                : "Create channel and start first Short"}
        </Button>
      )}
    </div>
  );
}

export function ConfirmationFields({
  input,
  budget,
  setBudget,
}: {
  input: WizardInput;
  budget: BriefInput["budgetPolicy"];
  setBudget: (policy: BriefInput["budgetPolicy"]) => void;
}): JSX.Element {
  return (
    <>
      <p>
        <strong>Channel name:</strong> {input.channelName}
      </p>
      <p>
        <strong>Niche or topic:</strong> {input.niche}
      </p>
      <p>
        {input.audience} · {input.language} · {input.voiceId} · {input.cadence.localTime} (
        {input.cadence.timezone})
      </p>
      <p>
        A typical 45-second Short is estimated at $4.13, with about $4.93 needed for the base
        budget. Shot planning refines the estimate.
      </p>
      <BudgetFields policy={budget} onChange={setBudget} />
    </>
  );
}
