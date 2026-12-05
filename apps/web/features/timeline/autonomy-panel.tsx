"use client";
import { useEffect, useState, type JSX } from "react";
import type {
  RunAutonomyStatus,
  RunSummary,
} from "../../../../packages/contracts/src/run-experience";
import { Alert, SelectField } from "../../components/ui/primitives";
import { runClient, runRequest } from "./client";

const approvalModes = {
  L1: "Approve each planning stage",
  L2: "Approve before publishing",
  L3: "Automatic approval when checks pass",
} as const;

export function AutonomyPanel({
  workspaceId,
  run,
  editable,
  refresh,
}: {
  workspaceId: string;
  run: RunSummary;
  editable: boolean;
  refresh: () => void;
}): JSX.Element {
  const [status, setStatus] = useState<RunAutonomyStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void runClient.status(workspaceId, run.id).then(
      (data) => {
        if (active) setStatus(data);
      },
      (e: unknown) => {
        if (active) setError(String(e));
      },
    );
    return (): void => {
      active = false;
    };
  }, [workspaceId, run.id]);
  const choose = async (requested: string): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await runRequest(`run-experience/${run.id}/autonomy`, workspaceId, { requested });
      refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section>
      <ApprovalMode run={run} />
      <AutonomyStatus status={status} />
      <AutonomySelection run={run} editable={editable} busy={busy} choose={choose} />
      {error && (
        <Alert tone="danger" title="Autonomy needs attention">
          {error}
        </Alert>
      )}
    </section>
  );
}

function ApprovalMode({ run }: { run: RunSummary }): JSX.Element {
  return (
    <>
      <h2>Approval settings</h2>
      <p>
        <strong>{approvalModes[run.effectiveAutonomy]}</strong> ({run.effectiveAutonomy})
      </p>
      {run.requestedAutonomy !== run.effectiveAutonomy && (
        <p>
          You requested {run.requestedAutonomy}. This run is using {run.effectiveAutonomy} instead.
        </p>
      )}
    </>
  );
}

function AutonomyStatus({ status }: { status: RunAutonomyStatus | null }): JSX.Element {
  return (
    <>
      {" "}
      {status && (
        <>
          <p>
            {status.approvedShorts} approved Shorts on this channel.{" "}
            {status.samples === 0
              ? "No review history to compare with the critic yet."
              : `Your decisions agreed with the critic on ${status.agreements} of ${status.samples} recent reviews.`}
          </p>
          {status.approvedShorts < 10 ? (
            <p>Automatic approval becomes available after 10 approved Shorts.</p>
          ) : (
            <p>
              Automatic approval is available if you turn it on. Safety and budget checks still
              apply.
            </p>
          )}
          {status.offerL3 && (
            <p>Try full auto (L3){status.recommended ? " — recommended at 8/10 or better" : ""}.</p>
          )}
        </>
      )}
    </>
  );
}

function AutonomySelection({
  run,
  editable,
  busy,
  choose,
}: {
  run: RunSummary;
  editable: boolean;
  busy: boolean;
  choose: (requested: string) => Promise<void>;
}): JSX.Element {
  return (
    <>
      {" "}
      {editable && run.state === "PLANNING" && (
        <SelectField
          id="run-approval-mode"
          label="When to ask for approval"
          disabled={busy}
          value={run.requestedAutonomy}
          onChange={(event) => void choose(event.target.value)}
        >
          <option value="L1">L1 — approve each stage</option>
          <option value="L2">L2 — approve before publish</option>
          <option value="L3" disabled={run.approvedShortsAtStart < 10}>
            L3 — full auto
          </option>
        </SelectField>
      )}
    </>
  );
}
