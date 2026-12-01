"use client";

import { useRef, type JSX, type RefObject } from "react";
import { Icon } from "../../components/ui/icon";
import { Badge, Button } from "../../components/ui/primitives";
import { Modal } from "../../components/ui/studio";
import type { SocialAccount } from "./model";
import styles from "./youtube-connection.module.css";

type AccountActions = {
  locked: boolean;
  canReconnect: boolean;
  check: () => void;
  refresh: () => void;
  reconnect: () => void;
  disconnect: () => void;
};

function connectionStatus(account: SocialAccount): { label: string; tone: "success" | "warning" } {
  switch (account.status) {
    case "REVOCATION_PENDING":
      return { label: "Disconnect pending", tone: "warning" };
    case "REVOCATION_FAILED":
      return { label: "Couldn’t disconnect", tone: "warning" };
    case "REAUTH_REQUIRED":
      return { label: "Reconnect needed", tone: "warning" };
    case "CONNECTED":
      if (account.health === "AUTH_REQUIRED") return { label: "Reconnect needed", tone: "warning" };
      if (account.health === "HEALTHY") return { label: "Connected", tone: "success" };
      return { label: "Connection unavailable", tone: "warning" };
    default:
      return { label: "Status unknown", tone: "warning" };
  }
}

export function YouTubeAccountCard({
  account,
  channelName,
  actions,
}: {
  account: SocialAccount;
  channelName: string | undefined;
  actions?: AccountActions;
}): JSX.Element {
  const status = connectionStatus(account);
  const reconnectFirst = status.label === "Reconnect needed";
  return (
    <li className={styles.accountCard}>
      <div className={styles.cardHeader}>
        <div className={styles.identity}>
          <span className={styles.mark}>
            <Icon name="play" />
          </span>
          <div>
            <h3>{account.displayName}</h3>
            {account.username && <p>{account.username}</p>}
          </div>
        </div>
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      <p className={styles.linkedChannel}>
        {channelName ? (
          <>
            Linked to <strong>{channelName}</strong> in ReelForge
          </>
        ) : (
          "Linked ReelForge channel unavailable"
        )}
      </p>
      {actions && <ConnectionActions actions={actions} reconnectFirst={reconnectFirst} />}
      <ConnectionDetails
        account={account}
        reconnectFirst={reconnectFirst}
        {...(actions ? { actions } : {})}
      />
    </li>
  );
}

function ConnectionActions({
  actions,
  reconnectFirst,
}: {
  actions: AccountActions;
  reconnectFirst: boolean;
}): JSX.Element {
  return (
    <div className="rf-action-row">
      {reconnectFirst ? (
        <Button disabled={actions.locked || !actions.canReconnect} onClick={actions.reconnect}>
          Reconnect YouTube
        </Button>
      ) : (
        <Button tone="secondary" disabled={actions.locked} onClick={actions.check}>
          Check connection
        </Button>
      )}
    </div>
  );
}

function ConnectionDetails({
  account,
  reconnectFirst,
  actions,
}: {
  account: SocialAccount;
  reconnectFirst: boolean;
  actions?: AccountActions;
}): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <details className={styles.details}>
        <summary>{actions ? "Connection details and actions" : "Connection details"}</summary>
        <p className={styles.accountId}>
          YouTube channel ID: <code>{account.remoteAccountId}</code>
        </p>
        {actions && (
          <div className="rf-action-row">
            <Button tone="secondary" disabled={actions.locked} onClick={actions.refresh}>
              Refresh channel details
            </Button>
            {reconnectFirst ? (
              <Button tone="secondary" disabled={actions.locked} onClick={actions.check}>
                Check connection
              </Button>
            ) : (
              <Button
                tone="secondary"
                disabled={actions.locked || !actions.canReconnect}
                onClick={actions.reconnect}
              >
                Reconnect YouTube
              </Button>
            )}
            <Button
              tone="danger"
              disabled={actions.locked}
              onClick={() => dialog.current?.showModal()}
            >
              Disconnect
            </Button>
          </div>
        )}
      </details>
      {actions && (
        <DisconnectConfirmation
          accountName={account.displayName}
          dialog={dialog}
          actions={actions}
        />
      )}
    </>
  );
}

function DisconnectConfirmation({
  accountName,
  dialog,
  actions,
}: {
  accountName: string;
  dialog: RefObject<HTMLDialogElement | null>;
  actions: AccountActions;
}): JSX.Element {
  return (
    <Modal dialog={dialog} title="Disconnect YouTube?">
      <p>This unlinks {accountName} from ReelForge. It won’t delete any YouTube uploads.</p>
      <div className="rf-action-row">
        <Button tone="secondary" onClick={() => dialog.current?.close()}>
          Keep connected
        </Button>
        <Button
          tone="danger"
          disabled={actions.locked}
          onClick={() => {
            dialog.current?.close();
            actions.disconnect();
          }}
        >
          Disconnect YouTube
        </Button>
      </div>
    </Modal>
  );
}
