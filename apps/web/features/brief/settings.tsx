"use client";
import type { JSX, ReactNode } from "react";
import { Alert, Button, Panel } from "../../components/ui/primitives";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import { BriefClient } from "./client";
import { useGenerationKeys } from "../../components/studio-resources";
import { ProviderKeyForm } from "./provider-key-form";
import { ProviderModelSettings } from "./provider-model-settings";
import { StudioLink } from "../../components/studio-link";
import { Skeleton } from "../../components/ui/studio";
import styles from "./provider-settings.module.css";

const ownerHint =
  "Keys are encrypted. Only the last four characters are shown when available. Saving a key does not test it.";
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
    <Panel aria-labelledby="provider-keys-heading">
      <header className={styles.header}>
        <div>
          <h2 id="provider-keys-heading">Provider keys</h2>
          <p>Connect Gemini to generate Shorts. Add Grok if you want a video fallback.</p>
        </div>
      </header>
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
      <div className={styles.grid}>
        {(["gemini", "xai"] as const).map((provider) => (
          <ProviderKeyForm
            key={provider}
            provider={provider}
            configured={loading || error ? null : (status?.[provider] ?? null)}
            keyLast4={status?.keyLast4?.[provider]}
            unreadable={!loading && !error && status?.unreadable?.includes(provider) === true}
            client={new BriefClient(workspaceId)}
            editable={editable}
            onSaved={retry}
          />
        ))}
      </div>
      <div className={styles.footer}>
        <p className="rf-field-hint">{editable ? ownerHint : memberHint}</p>
        {!footer && (
          <StudioLink href="/settings/providers">View model capabilities and rates</StudioLink>
        )}
      </div>
      {footer?.(status?.gemini === true || status?.xai === true)}
    </Panel>
  );
}
export { ProviderHealth } from "./provider-capabilities";
