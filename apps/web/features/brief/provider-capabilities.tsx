"use client";

import { useCallback, type JSX, type ReactNode } from "react";
import type { ProviderCapability } from "../../../../packages/contracts/src/foundations";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import { Alert, Badge, Button, Panel, StateMessage } from "../../components/ui/primitives";
import { useResource } from "../../components/ui/use-resource";
import { StudioLink } from "../../components/studio-link";
import { BriefClient } from "./client";
import styles from "./provider-settings.module.css";

const modelTypes: Record<ProviderCapability["kind"], string> = {
  VIDEO: "Video",
  IMAGE: "Images",
  TEXT: "Planning and review",
  TTS: "Narration",
  MUSIC: "Music",
};

const providerNames: Record<string, string> = { gemini: "Google Gemini", xai: "xAI · Grok" };

export function ProviderHealth(): JSX.Element {
  const workspace = useActiveWorkspace();
  return <CapabilityCatalog key={workspace.id} workspaceId={workspace.id} />;
}

function CapabilityCatalog({ workspaceId }: { workspaceId: string }): JSX.Element {
  const load = useCallback(() => new BriefClient(workspaceId).capabilities(), [workspaceId]);
  const { data, loading, error, retry } = useResource(load);

  return (
    <Panel aria-labelledby="provider-catalog-heading">
      <header className={styles.header}>
        <div>
          <h2 id="provider-catalog-heading">Model capabilities and rates</h2>
          <p>
            See what your workspace’s models support. This page does not test credentials or check
            live provider status.
          </p>
        </div>
        <StudioLink href="/settings">Back to Provider keys</StudioLink>
      </header>
      {error && (
        <Alert tone="danger" title="Model catalog unavailable">
          <p>Could not load the model catalog. Try again.</p>
          <Button tone="secondary" onClick={retry}>
            Retry catalog
          </Button>
        </Alert>
      )}
      {loading && !data && (
        <StateMessage kind="loading" description="Loading model capabilities…" />
      )}
      {data?.length === 0 && <p>No model information is available for this workspace.</p>}
      {data && data.length > 0 && (
        <ul className={styles.catalog} role="list">
          {data.map((model) => (
            <li className={styles.capability} key={model.id}>
              <ModelCard model={model} />
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function ModelCard({ model }: { model: ProviderCapability }): JSX.Element {
  const supports = descriptions(model);
  return (
    <>
      <header className={styles.cardHeader}>
        <div className={styles.modelName}>
          <p className="rf-eyebrow">{providerNames[model.providerId] ?? model.providerId}</p>
          <h3>{model.modelId}</h3>
        </div>
        <Badge>{modelTypes[model.kind]}</Badge>
      </header>
      <CapabilitySpecs model={model} />
      {supports.length > 0 && (
        <ul className={styles.features} aria-label="Supported features">
          {supports.map((feature) => (
            <li key={feature}>
              <Badge>{feature}</Badge>
            </li>
          ))}
        </ul>
      )}
      {model.kind === "VIDEO" && <Pricing rates={model.pricePerSecond} />}
    </>
  );
}

function descriptions(model: ProviderCapability): string[] {
  return [
    model.firstLastFrame ? "Pinned first and last frames" : "",
    model.nativeAudio ? "Native audio" : "",
    model.maxExtensionSeconds > 0 ? `Extends up to ${model.maxExtensionSeconds}s` : "",
    model.asynchronous ? "Background processing" : "",
    model.polling ? "Progress checks" : "",
  ].filter(Boolean);
}

function CapabilitySpecs({ model }: { model: ProviderCapability }): JSX.Element | null {
  const { minDurationSeconds, maxDurationSeconds, aspects, frameRates, maxReferenceImages } = model;
  const duration =
    minDurationSeconds === maxDurationSeconds
      ? `${maxDurationSeconds}s`
      : `${minDurationSeconds}–${maxDurationSeconds}s`;
  if (!maxDurationSeconds && !aspects.length && !frameRates.length && !maxReferenceImages)
    return null;
  return (
    <dl className={styles.specs}>
      {maxDurationSeconds > 0 && <Specification title="Clip duration">{duration}</Specification>}
      {aspects.length > 0 && (
        <Specification title="Aspect ratios">{aspects.join(", ")}</Specification>
      )}
      {frameRates.length > 0 && (
        <Specification title="Frame rates">{frameRates.join(", ")} fps</Specification>
      )}
      {maxReferenceImages > 0 && (
        <Specification title="Reference images">Up to {maxReferenceImages}</Specification>
      )}
    </dl>
  );
}

function Pricing({ rates }: { rates: ProviderCapability["pricePerSecond"] }): JSX.Element {
  return (
    <div className={styles.pricing}>
      <h4>Rates per second (USD)</h4>
      <dl className={styles.rates}>
        {Object.entries(rates).map(([resolution, price]) => (
          <Specification key={resolution} title={resolution}>
            {price === null ? "Not available" : `$${price / 1_000_000}`}
          </Specification>
        ))}
      </dl>
    </div>
  );
}

function Specification({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <div>
      <dt>{title}</dt>
      <dd>{children}</dd>
    </div>
  );
}
