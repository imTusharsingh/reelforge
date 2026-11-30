"use client";
import { useEffect, useRef, useState, type FormEvent, type JSX } from "react";
import { Alert, Badge, Button, Panel, StateMessage } from "../../components/ui/primitives";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import { BriefClient, type KeyStatus, type SetupPorts } from "./client";
import { ensureCsrfToken } from "../../lib/csrf";
import { StudioLink } from "../../components/studio-link";
import { Skeleton } from "../../components/ui/studio";
import type { ProviderCapability } from "../../../../packages/contracts/src/foundations";

const ownerHint = "Workspace keys are encrypted when saved. Existing key values are never shown.";
const memberHint = "Only workspace owners can add or replace provider keys.";

export function ProviderSettings(): JSX.Element {
  const workspace = useActiveWorkspace();
  return (
    <Settings
      key={`${workspace.id}:${workspace.role}`}
      workspaceId={workspace.id}
      editable={workspace.role === "OWNER"}
    />
  );
}
function Settings({
  workspaceId,
  editable,
}: {
  workspaceId: string;
  editable: boolean;
}): JSX.Element {
  const [status, setStatus] = useState<KeyStatus | null>(null);
  const [error, setError] = useState("");
  const load = (): void => {
    void new BriefClient(workspaceId)
      .keys()
      .then((data) => {
        setStatus(data);
        setError("");
      })
      .catch(() =>
        setError("Provider key settings are unavailable until the provider service is ready."),
      );
  };
  useEffect(load, [workspaceId]);
  return (
    <Panel>
      <h2>Provider keys</h2>
      <p>
        A Gemini key is required to generate Shorts. xAI is optional and enables the video fallback.
        Configuration status does not check whether a key works. Replace keys after active jobs
        finish.
      </p>
      <p className="rf-muted">{editable ? ownerHint : memberHint}</p>
      {error && (
        <Alert tone="danger" title="Settings unavailable">
          {error}
        </Alert>
      )}
      {!error && !status && <Skeleton label="Checking key configuration…" />}
      {error && (
        <Button tone="secondary" onClick={load}>
          Retry key status
        </Button>
      )}
      <div className="rf-ideas">
        {(["gemini", "xai"] as const).map((provider) => (
          <KeyForm
            key={provider}
            provider={provider}
            configured={status?.[provider] ?? null}
            client={new BriefClient(workspaceId)}
            editable={editable}
            onSaved={load}
          />
        ))}
      </div>
      <StudioLink href="/settings/providers">Provider health and capabilities</StudioLink>
    </Panel>
  );
}
const providers = {
  gemini: {
    name: "Google Gemini",
    route: "Primary provider",
    detail: "ReelForge uses Gemini for planning and as the first choice for video.",
  },
  xai: {
    name: "xAI",
    route: "Video fallback",
    detail:
      "ReelForge can use xAI when the primary video route is unavailable and the run permits a fallback.",
  },
} as const;

function KeyForm({
  provider,
  configured,
  client,
  editable,
  onSaved,
}: {
  provider: "gemini" | "xai";
  configured: boolean | null;
  client: SetupPorts;
  editable: boolean;
  onSaved: () => void;
}): JSX.Element {
  const state = useKeyFormState({ provider, configured, client, editable, onSaved });
  return <KeyFormView {...state} />;
}
type KeyFormState = {
  provider: "gemini" | "xai";
  configured: boolean | null;
  editable: boolean;
  input: import("react").RefObject<HTMLInputElement | null>;
  busy: boolean;
  error: string;
  submit: (event: FormEvent) => Promise<void>;
};
function useKeyFormState({
  provider,
  configured,
  client,
  editable,
  onSaved,
}: {
  provider: "gemini" | "xai";
  configured: boolean | null;
  client: SetupPorts;
  editable: boolean;
  onSaved: () => void;
}): KeyFormState {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    let secret = input.current?.value ?? "";
    if (input.current) input.current.value = "";
    setBusy(true);
    setError("");
    try {
      await ensureCsrfToken();
      await client.saveKey(provider, secret);
      onSaved();
    } catch (error) {
      setError(
        error instanceof Error && error.message.trim()
          ? error.message
          : "Key was not saved. Paste it again to retry.",
      );
    } finally {
      secret = "";
      setBusy(false);
    }
  };
  return { provider, configured, editable, input, busy, error, submit };
}
function KeyFormView({
  provider,
  configured,
  editable,
  input,
  busy,
  error,
  submit,
}: ReturnType<typeof useKeyFormState>): JSX.Element {
  const info = providers[provider];
  return (
    <section
      className="rf-panel rf-stack rf-provider-card"
      aria-labelledby={`provider-${provider}`}
    >
      <header className="rf-toolbar">
        <div>
          <p className="rf-eyebrow">{info.route}</p>
          <h3 id={`provider-${provider}`}>{info.name}</h3>
        </div>
        <div role="status">
          <Badge tone={configured ? "success" : "neutral"}>
            {configured === null ? "Status unknown" : configured ? "Configured" : "Not configured"}
          </Badge>
        </div>
      </header>
      <p>{info.detail}</p>
      {editable && (
        <form onSubmit={submit} className="rf-form">
          {error && (
            <Alert tone="danger" title="Unable to save key">
              {error}
            </Alert>
          )}
          <div className="rf-field">
            <label htmlFor={`key-${provider}`}>
              {configured ? "Replacement" : "New"} {info.name} API key
            </label>
            <input
              ref={input}
              id={`key-${provider}`}
              className="rf-input"
              type="password"
              autoComplete="off"
              required
              disabled={busy}
            />
          </div>
          <Button type="submit" loading={busy}>
            {configured ? "Replace key" : "Save key"}
          </Button>
        </form>
      )}
    </section>
  );
}

export function ProviderHealth(): JSX.Element {
  const workspace = useActiveWorkspace();
  return <Health key={workspace.id} workspaceId={workspace.id} />;
}
function Health({ workspaceId }: { workspaceId: string }): JSX.Element {
  const state = useHealthState({ workspaceId });
  return <HealthView {...state} />;
}
function useHealthState({ workspaceId }: { workspaceId: string }): {
  capabilities: ProviderCapability[] | null;
  error: string;
} {
  const [capabilities, setCapabilities] = useState<ProviderCapability[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void new BriefClient(workspaceId)
      .capabilities()
      .then((data) => {
        if (active) setCapabilities(data);
      })
      .catch(() => {
        if (active) setError("Provider health is unavailable until the provider service is ready.");
      });
    return (): void => {
      active = false;
    };
  }, [workspaceId]);
  return { capabilities, error };
}
function HealthView({ capabilities, error }: ReturnType<typeof useHealthState>): JSX.Element {
  return (
    <Panel>
      <h2>Provider health and capabilities</h2>
      <p>Registry data only. Opening this page never probes a live provider.</p>
      {error && (
        <Alert tone="danger" title="Health unavailable">
          {error}
        </Alert>
      )}
      {!capabilities && !error && (
        <StateMessage kind="loading" description="Loading capabilities…" />
      )}
      {capabilities?.length === 0 && <p>No capabilities configured.</p>}
      {capabilities && capabilities.length > 0 && (
        <div
          className="rf-table-scroll"
          role="region"
          aria-label="Provider capabilities"
          tabIndex={0}
        >
          <CapabilityMatrix capabilities={capabilities} />
        </div>
      )}
    </Panel>
  );
}

function CapabilityMatrix({ capabilities }: { capabilities: ProviderCapability[] }): JSX.Element {
  return (
    <table>
      <caption>Provider capability matrix</caption>
      <thead>
        <tr>
          {[
            "Provider / model",
            "Health",
            "Kind",
            "Duration",
            "Aspects / fps",
            "References",
            "Features",
            "USD per second",
          ].map((title) => (
            <th scope="col" key={title}>
              {title}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {capabilities.map((item) => (
          <tr key={item.id}>
            <th scope="row">
              {item.providerId} / {item.modelId}
            </th>
            <td>{item.health}</td>
            <td>{item.kind}</td>
            <td>
              {item.minDurationSeconds}–{item.maxDurationSeconds}s
            </td>
            <td>
              {item.aspects.join(", ")} / {item.frameRates.join(", ")}
            </td>
            <td>{item.maxReferenceImages}</td>
            <td>
              {item.firstLastFrame ? "Pinned frames. " : ""}
              {item.nativeAudio ? "Native audio. " : ""}Extension {item.maxExtensionSeconds}s.{" "}
              {item.asynchronous ? "Async. " : ""}
              {item.polling ? "Polling." : ""}
            </td>
            <td>
              {Object.entries(item.pricePerSecond)
                .map(
                  ([resolution, price]) =>
                    `${resolution}: ${price === null ? "unavailable" : `$${price / 1_000_000}`}`,
                )
                .join("; ")}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
