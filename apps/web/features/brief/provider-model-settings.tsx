"use client";
import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from "react";
import { Alert, Button, Panel, SelectField, StateMessage } from "../../components/ui/primitives";
import { useResource } from "../../components/ui/use-resource";
import { ensureCsrfToken } from "../../lib/csrf";
import { BriefClient } from "./client";
import styles from "./provider-settings.module.css";
import {
  matchesModels,
  modelPurposes,
  type ModelPurpose,
  type ModelSelection,
  type WorkspaceModels,
} from "./provider-models";

const labels: Record<ModelPurpose, string> = {
  video: "Primary video (Google Gemini)",
  image: "Reference images (Google Gemini)",
  text: "Planning, writing, and review (Google Gemini)",
  tts: "Narration (Google Gemini)",
  music: "Music (Google Gemini)",
  xaiVideo: "Fallback video (xAI)",
};

export function ProviderModelSettings({
  workspaceId,
  editable,
}: {
  workspaceId: string;
  editable: boolean;
}): JSX.Element {
  const load = useCallback(() => new BriefClient(workspaceId).models(), [workspaceId]);
  const { data, loading, error, retry } = useResource(load);
  return (
    <Panel aria-labelledby="provider-models-heading">
      <header className={styles.header}>
        <div>
          <h2 id="provider-models-heading">Provider models</h2>
          <p>Choose models for new runs. Queued and in-progress runs keep their original models.</p>
        </div>
      </header>
      <p className="rf-field-hint">
        Only validated models are listed. Some tasks have just one option.
      </p>
      {!editable && <p className="rf-muted">Only workspace owners can change these models.</p>}
      {loading && <StateMessage kind="loading" description="Loading provider models…" />}
      {!loading && error && (
        <StateMessage
          kind="error"
          description="Provider model settings are unavailable."
          action={
            <Button tone="secondary" onClick={retry}>
              Retry loading models
            </Button>
          }
        />
      )}
      {!loading && !error && data && (
        <ModelForm initial={data} workspaceId={workspaceId} editable={editable} />
      )}
    </Panel>
  );
}

type ModelFormState = {
  settings: WorkspaceModels;
  draft: ModelSelection;
  canSave: boolean;
  busy: boolean;
  notice: string;
  error: string;
  edit: (selection: ModelSelection) => void;
  save: (event: FormEvent) => Promise<void>;
  restoreDefaults: () => void;
};

function useModelForm(
  initial: WorkspaceModels,
  workspaceId: string,
  editable: boolean,
): ModelFormState {
  const [settings, setSettings] = useState(initial);
  const [draft, setDraft] = useState(initial.selected);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const canSave = !!settings.needsRepair || !matchesModels(settings.selected, draft);

  const edit = (selection: ModelSelection): void => {
    setDraft(selection);
    setError("");
    setNotice("");
  };
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!editable || !canSave || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await ensureCsrfToken();
      if (!mounted.current) return;
      const persisted = await new BriefClient(workspaceId).saveModels(draft);
      if (!mounted.current) return;
      setSettings(persisted);
      setDraft(persisted.selected);
      setNotice("Model choices saved for new runs.");
    } catch {
      if (mounted.current)
        setError("Model choices could not be saved. Your edits are still here. Try saving again.");
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  return {
    settings,
    draft,
    canSave,
    busy,
    notice,
    error,
    edit,
    save,
    restoreDefaults: (): void => edit(settings.defaults),
  };
}

function ModelForm({
  initial,
  workspaceId,
  editable,
}: {
  initial: WorkspaceModels;
  workspaceId: string;
  editable: boolean;
}): JSX.Element {
  const state = useModelForm(initial, workspaceId, editable);
  const fields = modelPurposes.map((purpose) => (
    <ModelField
      key={purpose}
      purpose={purpose}
      value={state.draft[purpose]}
      settings={state.settings}
      editable={editable}
      busy={state.busy}
      onChange={(value) => state.edit({ ...state.draft, [purpose]: value })}
    />
  ));
  const warning = state.settings.needsRepair && (
    <Alert tone="warning" title="Saved models are no longer supported">
      {editable
        ? "The defaults are shown below. Save these or choose other supported models before starting a new run."
        : "The defaults are shown below. Ask a workspace owner to save supported models before starting a new run."}
    </Alert>
  );
  if (!editable)
    return (
      <div className="rf-form">
        {warning}
        <div className={styles.modelGrid}>{fields}</div>
      </div>
    );
  return (
    <form className="rf-form" onSubmit={state.save}>
      {warning}
      <div className={styles.modelGrid}>{fields}</div>
      <ModelActions state={state} />
    </form>
  );
}

function ModelActions({ state }: { state: ModelFormState }): JSX.Element {
  return (
    <>
      <div className="rf-actions">
        <Button
          tone="secondary"
          disabled={state.busy || matchesModels(state.draft, state.settings.defaults)}
          onClick={state.restoreDefaults}
        >
          Use defaults
        </Button>
        <Button
          type="submit"
          disabled={!state.canSave}
          loading={state.busy}
          loadingLabel="Saving models…"
        >
          Save models
        </Button>
      </div>
      <p className="rf-field-hint">Selecting defaults is not saved until you choose Save models.</p>
      {state.notice && <p role="status">{state.notice}</p>}
      {state.error && (
        <Alert tone="danger" title="Unable to save models">
          {state.error}
        </Alert>
      )}
    </>
  );
}

function ModelField({
  purpose,
  value,
  settings,
  editable,
  busy,
  onChange,
}: {
  purpose: ModelPurpose;
  value: string;
  settings: WorkspaceModels;
  editable: boolean;
  busy: boolean;
  onChange: (value: string) => void;
}): JSX.Element {
  const id = `provider-model-${purpose}`;
  const hintId = `${id}-default`;
  const options = settings.options[purpose];
  return (
    <div>
      {editable ? (
        <SelectField
          id={id}
          label={labels[purpose]}
          value={value}
          aria-describedby={hintId}
          disabled={busy || options.length === 1}
          onChange={(event) => {
            if (options.includes(event.target.value)) onChange(event.target.value);
          }}
        >
          {options.map((model) => (
            <option key={model} value={model}>
              {model}
            </option>
          ))}
        </SelectField>
      ) : (
        <p>
          <strong>{labels[purpose]}:</strong> {value}
        </p>
      )}
      <p className="rf-field-hint" id={hintId}>
        Default: {settings.defaults[purpose]}
      </p>
    </div>
  );
}
