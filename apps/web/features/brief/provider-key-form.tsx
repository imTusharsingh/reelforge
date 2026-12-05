"use client";

import { useEffect, useRef, useState, type FormEvent, type JSX } from "react";
import { Alert, Badge, Button } from "../../components/ui/primitives";
import { Modal } from "../../components/ui/studio";
import { ensureCsrfToken } from "../../lib/csrf";
import type { SetupPorts } from "./client";
import styles from "./provider-settings.module.css";

const providers = {
  gemini: {
    name: "Google Gemini",
    route: "Primary provider",
    detail: "Required for Shorts. Runs planning, images, primary video, narration, and music.",
  },
  xai: {
    name: "xAI",
    route: "Video fallback",
    detail: "Optional. Grok can generate video when Gemini is unavailable and fallback is allowed.",
  },
} as const;

type KeyFormProps = {
  provider: keyof typeof providers;
  configured: boolean | null;
  unreadable?: boolean;
  keyLast4?: string | undefined;
  client: SetupPorts;
  editable: boolean;
  onSaved: () => void;
};

function useKeyForm({ provider, configured, client, onSaved }: KeyFormProps): {
  input: React.RefObject<HTMLInputElement | null>;
  dialog: React.RefObject<HTMLDialogElement | null>;
  busy: boolean;
  error: string;
  visible: boolean;
  setVisible: (value: boolean) => void;
  submit: (event: FormEvent) => void;
  save: () => Promise<void>;
} {
  const input = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const saving = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [visible, setVisible] = useState(false);
  const save = async (): Promise<void> => {
    if (saving.current || configured === null || !input.current?.value.trim()) return;
    saving.current = true;
    const secret = input.current.value;
    input.current.value = "";
    setVisible(false);
    if (dialog.current?.open) dialog.current.close();
    setBusy(true);
    setError("");
    try {
      await ensureCsrfToken();
      if (!mounted.current) return;
      await client.saveKey(provider, secret);
      if (mounted.current) onSaved();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Key was not saved. Paste it again to retry.",
      );
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (saving.current || configured === null || !input.current?.value.trim()) return;
    if (configured) {
      setVisible(false);
      if (!dialog.current?.open) dialog.current?.showModal();
    } else void save();
  };
  return { input, dialog, busy, error, visible, setVisible, submit, save };
}

export function ProviderKeyForm(props: KeyFormProps): JSX.Element {
  const { provider, configured, editable, unreadable, keyLast4 } = props;
  const saved = unreadable ? true : configured;
  const state = useKeyForm({ ...props, configured: saved });
  const info = providers[provider];
  return (
    <section className={styles.keyCard} aria-labelledby={`provider-${provider}`}>
      <header className={styles.cardHeader}>
        <div>
          <p className="rf-eyebrow">{info.route}</p>
          <h3 id={`provider-${provider}`}>{info.name}</h3>
        </div>
        <div role="status">
          <Badge tone={unreadable ? "warning" : configured ? "success" : "neutral"}>
            {unreadable
              ? "Saved key unreadable"
              : configured === null
                ? "Status unknown"
                : configured
                  ? "Configured"
                  : "Not configured"}
            {configured && !unreadable && keyLast4 && (
              <>
                <span aria-hidden="true"> ••••{keyLast4}</span>
                <span className={styles.visuallyHidden}> key ending in {keyLast4}</span>
              </>
            )}
          </Badge>
        </div>
      </header>
      <p className={styles.description}>{info.detail}</p>
      {unreadable && (
        <Alert tone="warning" title="ReelFurnace can’t decrypt this key">
          Restore the original workspace key vault configuration or save a replacement for new work.
        </Alert>
      )}
      {editable && <EditableKey provider={provider} configured={saved} state={state} />}
    </section>
  );
}

function EditableKey({
  provider,
  configured,
  state,
}: {
  provider: keyof typeof providers;
  configured: boolean | null;
  state: ReturnType<typeof useKeyForm>;
}): JSX.Element {
  const { input, dialog, busy, error, visible, setVisible, submit, save } = state;
  const name = providers[provider].name;
  return (
    <>
      <form onSubmit={submit} className="rf-form">
        {error && (
          <Alert tone="danger" title="Unable to save key">
            {error}
          </Alert>
        )}
        <div className="rf-field">
          <label htmlFor={`key-${provider}`}>
            {configured ? "Replacement" : "New"} {name} API key
          </label>
          <input
            ref={input}
            id={`key-${provider}`}
            className="rf-input"
            type={visible ? "text" : "password"}
            autoComplete="off"
            aria-describedby={configured ? `key-${provider}-hint` : undefined}
            autoCapitalize="off"
            spellCheck={false}
            placeholder={configured ? "Saved key" : "Paste API key"}
            required
            disabled={busy || configured === null}
          />
        </div>
        {configured && (
          <p className="rf-field-hint" id={`key-${provider}-hint`}>
            Show key only reveals what you type, never the saved key.
          </p>
        )}
        <div className={styles.actions}>
          <Button
            type="button"
            tone="secondary"
            onClick={() => setVisible(!visible)}
            disabled={busy || configured === null}
          >
            {visible ? "Hide key" : "Show key"}
          </Button>
          <Button type="submit" loading={busy} disabled={configured === null}>
            Save key
          </Button>
        </div>
      </form>
      <ReplacementDialog name={name} dialog={dialog} save={save} />
    </>
  );
}

function ReplacementDialog({
  name,
  dialog,
  save,
}: {
  name: string;
  dialog: React.RefObject<HTMLDialogElement | null>;
  save: () => Promise<void>;
}): JSX.Element {
  return (
    <Modal title={`Replace the ${name} API key?`} dialog={dialog}>
      <p>
        New runs use the replacement. Runs queued since the upgrade keep their original key. Wait
        for pre-upgrade runs before replacing their key, and for all jobs using the old key to
        settle before revoking it at the provider.
      </p>
      <div className="rf-actions">
        <Button type="button" tone="secondary" onClick={() => dialog.current?.close()}>
          Cancel
        </Button>
        <Button type="button" onClick={() => void save()}>
          Confirm replacement
        </Button>
      </div>
    </Modal>
  );
}
