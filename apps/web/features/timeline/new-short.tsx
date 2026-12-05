"use client";

import { useCallback, useRef, useState, type JSX } from "react";
import type { ChannelBrief } from "../../../../packages/contracts/src/foundations";
import { StudioLink } from "../../components/studio-link";
import { Alert, Button } from "../../components/ui/primitives";
import { Modal } from "../../components/ui/studio";
import { Icon } from "../../components/ui/icon";
import { ensureCsrfToken } from "../../lib/csrf";
import { ChannelPicker } from "../brief/channel-picker";
import {
  BriefClient,
  GenerationKeyRequiredError,
  UnsupportedNarrationLanguageError,
} from "../brief/client";
import { useGenerationKeys } from "../../components/studio-resources";
import { GenerationKeyNotice } from "../brief/generation-keys";
import { PublishingScope, usePublishingClient } from "../publishing/session";
import type { Channel } from "../publishing/model";

import { useResource } from "../../components/ui/use-resource";
import { dollars } from "./view-model";

type QueuedAttempt = { key: string; brief: ChannelBrief; approvedMaxMinor: number };

export function NewShort({ onQueued }: { onQueued?: () => void }): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const cycle = useRef(0);
  const [openedCycle, setOpenedCycle] = useState(0);
  const [attempts] = useState(() => new Map<string, QueuedAttempt>());
  const inFlight = useRef(false);
  const [locked, setLocked] = useState(false);
  return (
    <div className="rf-cluster">
      <StudioLink className="rf-button rf-button--secondary" href="/onboarding">
        New channel
      </StudioLink>
      <Button
        ref={trigger}
        id="new-short"
        data-tour-anchor="create"
        aria-haspopup="dialog"
        onClick={() => {
          if (!dialog.current || dialog.current.open) return;
          dialog.current.showModal();
          setOpenedCycle(++cycle.current);
        }}
      >
        <Icon name="plus" /> New Short
      </Button>
      <Modal title="Create a Short" dialog={dialog} onClose={() => trigger.current?.focus()}>
        {openedCycle > 0 && (
          <PublishingScope>
            <ChannelPicker disabled={locked}>
              {(channel) => (
                <QueueShort
                  key={`${channel.workspaceId}:${channel.id}`}
                  channel={channel}
                  attempts={attempts}
                  openedCycle={openedCycle}
                  cycle={cycle}
                  inFlight={inFlight}
                  onQueued={onQueued}
                  onBusy={setLocked}
                />
              )}
            </ChannelPicker>
          </PublishingScope>
        )}
      </Modal>
    </div>
  );
}

type QueueProps = {
  channel: Channel;
  attempts: Map<string, QueuedAttempt>;
  openedCycle: number;
  cycle: { current: number };
  inFlight: { current: boolean };
  onQueued: (() => void) | undefined;
  onBusy: (busy: boolean) => void;
};

function QueueShort(props: QueueProps): JSX.Element {
  const keys = useGenerationKeys(props.channel.workspaceId, props.openedCycle);
  const [approval, setApproval] = useState<HeadroomApproval>();
  const providerReady = keys.ready;
  const { role } = usePublishingClient();
  const { run, brief, busy, pending, error, selection, queue } = useQueueShort(
    props,
    providerReady,
    keys.retry,
    approval,
  );
  return (
    <div className="rf-stack">
      {!run && brief && (
        <ShortBudget
          brief={brief}
          flexible={hasHeadroom(approval, brief, props.openedCycle)}
          pending={pending}
          busy={busy}
          change={(value) =>
            setApproval(
              value
                ? {
                    cycle: props.openedCycle,
                    briefId: brief.id,
                    maximum: budgetChoices(brief).maximum,
                  }
                : undefined,
            )
          }
        />
      )}
      {!run && !pending && selection.loading && <p role="status">Loading Channel Brief…</p>}
      {!run && !pending && <GenerationKeyNotice keys={keys} owner={role === "OWNER"} />}
      <QueueShortStatus pending={!!pending} busy={busy} error={error || selection.error} />
      {!run && pending && !keys.loading && !keys.error && keys.data?.gemini === false && (
        <GenerationKeyNotice keys={keys} owner={role === "OWNER"} />
      )}
      {!run && !pending && (error || selection.error) && (
        <Button onClick={selection.retry} tone="secondary">
          Reload Brief
        </Button>
      )}
      {run ? (
        <Alert title="Short queued." tone="success">
          <StudioLink href={`/runs/${run}`}>Open live run</StudioLink>
        </Alert>
      ) : (
        <Button
          loading={busy}
          disabled={!brief || ((!providerReady || !!selection.error) && !pending)}
          onClick={() => void queue()}
        >
          {pending ? "Retry earlier submission" : "Queue Short"}
        </Button>
      )}
    </div>
  );
}

type HeadroomApproval = { cycle: number; briefId: string; maximum: number };

function hasHeadroom(
  approval: HeadroomApproval | undefined,
  brief: ChannelBrief,
  cycle: number,
): boolean {
  return (
    approval?.cycle === cycle &&
    approval.briefId === brief.id &&
    approval.maximum === budgetChoices(brief).maximum
  );
}

function budgetChoices(brief: ChannelBrief): { target: number; maximum: number } {
  const maximum = Math.min(800, brief.budgetPolicy.hardCapMinor);
  const target = Math.min(maximum, brief.budgetPolicy.targetMinor || maximum);
  return { target, maximum };
}

function ShortBudget({
  brief,
  flexible,
  pending,
  busy,
  change,
}: {
  brief: ChannelBrief;
  flexible: boolean;
  pending?: QueuedAttempt | undefined;
  busy: boolean;
  change: (value: boolean) => void;
}): JSX.Element {
  const { target, maximum } = budgetChoices(brief);
  const approved = pending?.approvedMaxMinor ?? (flexible ? maximum : target);
  return (
    <>
      <p>
        {brief.targetDurationSeconds}-second target · {dollars(approved)} maximum for this Short
      </p>
      {maximum > target && !pending && (
        <label>
          <input
            type="checkbox"
            checked={flexible}
            disabled={busy}
            onChange={(event) => change(event.currentTarget.checked)}
          />
          Allow up to {dollars(maximum)} if needed (target {dollars(target)})
        </label>
      )}
    </>
  );
}

type BriefSelection = { brief: ChannelBrief; cycle: number };
type QueueState = {
  run: string;
  brief: ChannelBrief | null;
  busy: boolean;
  pending: QueuedAttempt | undefined;
  error: string;
  selection: ReturnType<typeof useResource<BriefSelection>>;
  queue: () => Promise<void>;
};

function useQueueShort(
  { channel, attempts, openedCycle, cycle, inFlight, onBusy, onQueued }: QueueProps,
  providerReady: boolean,
  refreshKeys: () => void,
  approval: HeadroomApproval | undefined,
): QueueState {
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState<{ id: string; cycle: number }>();
  const run = queued?.cycle === openedCycle ? queued.id : "";
  const [error, setError] = useState("");
  const scope = `${channel.workspaceId}:${channel.id}`;
  const pending = attempts.get(scope);
  const selection = useQueueBrief(channel, attempts, scope, openedCycle);
  const brief =
    pending?.brief ??
    (selection.loading || selection.data?.cycle !== openedCycle ? null : selection.data.brief);
  const queue = async (): Promise<void> => {
    if (inFlight.current || run || !brief || (!pending && (!providerReady || selection.error)))
      return;
    inFlight.current = true;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      const { target, maximum } = budgetChoices(brief);
      const id = await submitScopedAttempt(
        brief,
        attempts,
        scope,
        hasHeadroom(approval, brief, openedCycle) ? maximum : target,
      );
      // Reopening while the same request is in flight must not discard its result.
      setQueued({ id, cycle: cycle.current });
      onQueued?.();
    } catch (cause) {
      if (cause instanceof GenerationKeyRequiredError) {
        if (!pending) attempts.delete(scope);
        refreshKeys();
        return;
      }
      // This specific server rejection means no run exists for the pinned Brief.
      if (cause instanceof UnsupportedNarrationLanguageError) {
        attempts.delete(scope);
        selection.retry();
      }
      setError(cause instanceof Error ? cause.message : "The request could not be completed.");
    } finally {
      inFlight.current = false;
      setBusy(false);
      onBusy(false);
    }
  };
  return { run, brief, busy, pending, error, selection, queue };
}

function useQueueBrief(
  channel: Channel,
  attempts: Map<string, QueuedAttempt>,
  scope: string,
  cycle: number,
): ReturnType<typeof useResource<BriefSelection>> {
  const { id, workspaceId } = channel;
  const load = useCallback(async (): Promise<BriefSelection> => {
    const brief = attempts.get(scope)?.brief ?? (await new BriefClient(workspaceId).briefs(id))[0];
    if (!brief) throw new Error("Save a Channel Brief in Settings to queue a Short.");
    return { brief, cycle };
  }, [attempts, scope, id, workspaceId, cycle]);
  return useResource(load);
}

function QueueShortStatus({
  pending,
  busy,
  error,
}: {
  pending: boolean;
  busy: boolean;
  error: string;
}): JSX.Element {
  if (pending) {
    return (
      <Alert
        tone={busy ? "info" : "warning"}
        title={busy ? "Checking submission" : "Earlier submission is unconfirmed"}
      >
        Retrying uses the original Channel Brief and won’t create a duplicate run.
      </Alert>
    );
  }
  return (
    <>
      <p>Queue a run using this channel’s latest Brief and budget caps.</p>
      {error && (
        <Alert tone="danger" title="Short could not be queued">
          {error}
        </Alert>
      )}
    </>
  );
}

async function submitScopedAttempt(
  brief: ChannelBrief,
  attempts: Map<string, QueuedAttempt>,
  scope: string,
  maximum: number,
): Promise<string> {
  const client = new BriefClient(brief.workspaceId);
  const pending = attempts.get(scope);
  const key = pending?.key ?? crypto.randomUUID();
  await ensureCsrfToken();
  const approvedMaxMinor = pending?.approvedMaxMinor ?? maximum;
  attempts.set(scope, { key, brief, approvedMaxMinor });
  const { id } = await client.queue(brief, key, approvedMaxMinor);
  attempts.delete(scope);
  return id;
}
