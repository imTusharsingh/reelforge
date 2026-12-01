"use client";
import { useEffect, useState, type JSX, type ReactNode } from "react";
import { Alert, Button, Panel, StateMessage } from "../../components/ui/primitives";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import { BriefClient } from "./client";
import { useGenerationKeys } from "../../components/studio-resources";
import { ProviderKeyForm } from "./provider-key-form";
import { ProviderModelSettings } from "./provider-model-settings";
import { StudioLink } from "../../components/studio-link";
import { Skeleton } from "../../components/ui/studio";
import type { ProviderCapability } from "../../../../packages/contracts/src/foundations";

const ownerHint = "Workspace keys are encrypted when saved. Existing key values are never shown.";
const memberHint = "Only workspace owners can add or replace provider keys.";

export function ProviderSettings(): JSX.Element {
  const workspace = useActiveWorkspace();
  return (
    <div className="rf-stack" key={`${workspace.id}:${workspace.role}`}>
      <WorkspaceProviderKeys workspaceId={workspace.id} editable={workspace.role === "OWNER"} />
      <ProviderModelSettings workspaceId={workspace.id} editable={workspace.role === "OWNER"} />
    </div>
  );
}
export function WorkspaceProviderKeys({
  workspaceId,
  editable,
  footer,
}: {
  workspaceId: string;
  editable: boolean;
  footer?: (configured: boolean) => ReactNode;
}): JSX.Element {
  const { data: status, error, loading, retry } = useGenerationKeys(workspaceId);
  return (
    <Panel>
      <h2>Provider keys</h2>
      <p>
        A Gemini key is required to generate Shorts. xAI (Grok) is optional and enables the video
        fallback. Keys belong to this workspace only. Configuration status does not check whether a
        key works. Replace keys after active jobs finish.
      </p>
      <p className="rf-muted">{editable ? ownerHint : memberHint}</p>
      {error && (
        <Alert tone="danger" title="Settings unavailable">
          Provider key settings are unavailable. Try checking the status again.
        </Alert>
      )}
      {loading && !status && <Skeleton label="Checking key configuration…" />}
      {error && (
        <Button tone="secondary" onClick={retry}>
          Retry key status
        </Button>
      )}
      <div className="rf-ideas">
        {(["gemini", "xai"] as const).map((provider) => (
          <ProviderKeyForm
            key={provider}
            provider={provider}
            configured={loading || error ? null : (status?.[provider] ?? null)}
            unreadable={!loading && !error && status?.unreadable?.includes(provider) === true}
            client={new BriefClient(workspaceId)}
            editable={editable}
            onSaved={retry}
          />
        ))}
      </div>
      {footer ? (
        footer(status?.gemini === true || status?.xai === true)
      ) : (
        <StudioLink href="/settings/providers">Provider health and capabilities</StudioLink>
      )}
    </Panel>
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
