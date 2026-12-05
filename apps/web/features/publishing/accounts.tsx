"use client";

import { useEffect, useState, type JSX } from "react";
import { useActiveWorkspace } from "../../components/studio-workspace-context";
import { useNotify } from "../../components/ui/notifications";
import { Alert, Badge, Button, Field, Panel, SelectField } from "../../components/ui/primitives";
import { isEditableRole, type PlatformAvailability } from "./model";
import {
  AccountRefreshNotice,
  YouTubeAccountCard,
  type AccountAction,
} from "./youtube-account-card";
import styles from "./youtube-connection.module.css";
import { usePublishingClient } from "./session";
import { useAccountLists } from "./use-account-lists";

type ActiveAction = "connect" | "reconcile" | "retry-list" | `${AccountAction}:${string}`;

export function Accounts(): JSX.Element {
  const workspace = useActiveWorkspace();
  const editable = isEditableRole(workspace.role);
  const api = usePublishingClient();
  const notify = useNotify();
  const { items, available, channels, replaceAccounts, hideRevoked, load } = useAccountLists(api);
  const [channel, setChannel] = useState("");
  const platform = available.find((item) => item.platform === "YOUTUBE");
  const [remoteAccountId, setRemoteAccountId] = useState("");
  const [error, setError] = useState("");
  const [active, setActive] = useState<ActiveAction | null>(null);
  const busy = active !== null;
  const { state: initialLoad, retry: retryInitialLoad } = useInitialAccountLoad(load);
  const [notice, setNotice] = useState("");
  const [refreshNotice, setRefreshNotice] = useState("");
  const [pending, setPending] = useState(() => api.pendingAccountScopes());
  const [inspected, setInspected] = useState(false);
  const locked = busy || pending.length > 0;
  const reconcile = async (): Promise<void> => {
    if (busy) return;
    setActive("reconcile");
    setError("");
    try {
      replaceAccounts(await api.reconcileAccounts());
      setInspected(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to refresh accounts.");
    } finally {
      setActive(null);
    }
  };
  const acknowledge = (): void => {
    try {
      for (const scope of pending) api.acknowledge(scope);
      setPending(api.pendingAccountScopes());
      setInspected(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to clear recovery state.");
    }
  };

  useConnectFeedback(notify, setNotice);

  const act = async <T,>(
    action: ActiveAction,
    operation: () => Promise<T>,
    success: string,
    onCompleted?: (result: T) => void,
  ): Promise<void> => {
    if (!editable || locked) return;
    setActive(action);
    setError("");
    setNotice("");
    setRefreshNotice("");
    notify(null);
    try {
      let result: T;
      try {
        result = await operation();
      } catch (cause) {
        notify({
          tone: "danger",
          title: "Account action failed",
          detail:
            cause instanceof Error ? cause.message : "Check the account status and try again.",
        });
        setPending(api.pendingAccountScopes());
        setInspected(false);
        return;
      }
      onCompleted?.(result);
      await refreshLists(success);
    } finally {
      setActive(null);
    }
  };

  const refreshLists = async (completed: string, retry = false): Promise<void> => {
    if (retry) {
      if (busy) return;
      setActive("retry-list");
    }
    try {
      await load();
      setRefreshNotice("");
      notify({ tone: "success", title: retry ? "Account lists refreshed." : completed });
    } catch {
      setRefreshNotice(completed);
    } finally {
      if (retry) setActive(null);
    }
  };

  const connect = async (
    targetChannel: string,
    targetPlatform: string,
    accountId: string,
    action: ActiveAction = "connect",
  ): Promise<void> => {
    if (!editable || locked || !targetChannel || !accountId) return;
    if (!available.some((item) => item.platform === targetPlatform && item.connectable)) {
      setError("Connection is unavailable for this platform.");
      return;
    }
    setActive(action);
    setError("");
    setNotice("");
    try {
      const authorizationUrl = await api.connect(targetChannel, targetPlatform, accountId);
      window.location.assign(authorizationUrl);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Connection failed.");
      setPending(api.pendingAccountScopes());
      setInspected(false);
      setActive(null);
    }
  };

  return (
    <section className="rf-stack">
      {error && (
        <Alert tone="danger" title="Request failed">
          {error}
        </Alert>
      )}
      {refreshNotice && (
        <AccountRefreshNotice
          completed={refreshNotice}
          busy={busy}
          refreshing={active === "retry-list"}
          retry={() => void refreshLists(refreshNotice, true)}
        />
      )}
      {notice && (
        <Alert tone="warning" title="YouTube connection incomplete">
          {notice}
        </Alert>
      )}
      {pending.length > 0 && (
        <Alert tone="warning" title="Previous account action may still be pending">
          Refresh and inspect the saved account status before another action.
          <div className="rf-action-row">
            <Button
              disabled={busy}
              loading={active === "reconcile"}
              loadingLabel="Refreshing accounts…"
              onClick={() => void reconcile()}
            >
              Refresh accounts
            </Button>
            <Button disabled={busy || !inspected} onClick={acknowledge}>
              I inspected the accounts
            </Button>
          </div>
        </Alert>
      )}
      <Panel aria-labelledby="youtube-connection-title">
        <div className={styles.sectionHeading}>
          <h2 id="youtube-connection-title">YouTube connection</h2>
          {!editable && <Badge>Read only</Badge>}
        </div>
        {!editable && <p>Only workspace owners and editors can manage connections.</p>}
        {initialLoad === "loading" ? (
          <p role="status">Loading YouTube connections…</p>
        ) : initialLoad === "failed" ? (
          <div className="rf-stack">
            <p role="alert">Couldn’t load your YouTube connections.</p>
            <Button tone="secondary" onClick={retryInitialLoad}>
              Retry loading connections
            </Button>
          </div>
        ) : items.length === 0 ? (
          <p>No YouTube channels are connected.</p>
        ) : (
          <ul className={styles.accountList}>
            {items.map((account) => (
              <YouTubeAccountCard
                key={account.id}
                account={account}
                channelName={channels.find((item) => item.id === account.channelId)?.name}
                {...(editable && {
                  actions: {
                    locked,
                    isPending: (action: AccountAction): boolean =>
                      active === `${action}:${account.id}`,
                    canReconnect: Boolean(platform?.connectable),
                    check: () =>
                      void act(
                        `check:${account.id}`,
                        () => api.checkAccountHealth(account.id),
                        "Connection checked.",
                      ),
                    refresh: () =>
                      void act(
                        `refresh:${account.id}`,
                        () => api.refreshAccount(account.id),
                        "Channel details refreshed.",
                      ),
                    reconnect: () =>
                      void connect(
                        account.channelId,
                        account.platform,
                        account.remoteAccountId,
                        `reconnect:${account.id}`,
                      ),
                    disconnect: () =>
                      void act(
                        `disconnect:${account.id}`,
                        () => api.revokeAccount(account.id),
                        "Account disconnected.",
                        hideRevoked,
                      ),
                  },
                })}
              />
            ))}
          </ul>
        )}
      </Panel>
      {editable && initialLoad === "ready" && (
        <Panel aria-labelledby="youtube-connect-title">
          <h3 id="youtube-connect-title">
            {items.length ? "Connect another YouTube channel" : "Connect a YouTube channel"}
          </h3>
          {!platform?.connectable ? (
            <p>
              YouTube connection isn’t available in this workspace. Ask your ReelFurnace
              administrator for help.
            </p>
          ) : (
            <form
              className={styles.connectForm}
              onSubmit={(event) => {
                event.preventDefault();
                void connect(channel, "YOUTUBE", remoteAccountId.trim());
              }}
            >
              <SelectField
                id="publish-channel"
                label="ReelFurnace channel"
                value={channel}
                onChange={(event) => setChannel(event.target.value)}
                required
              >
                <option value="">Choose a channel</option>
                {channels.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </SelectField>
              <Field
                id="remote-account"
                label="YouTube channel ID"
                value={remoteAccountId}
                onChange={(event) => setRemoteAccountId(event.target.value)}
                hint="Use your YouTube channel ID, not your @handle. You’ll authorize access on YouTube next."
                required
              />
              <div className="rf-action-row">
                <Button
                  type="submit"
                  disabled={locked || !channel || !remoteAccountId.trim() || !platform?.connectable}
                  loading={active === "connect"}
                  loadingLabel="Opening YouTube…"
                >
                  Continue to YouTube
                </Button>
              </div>
            </form>
          )}
        </Panel>
      )}
      {initialLoad === "ready" && <PublishingAvailability status={platform} />}
    </section>
  );
}

function PublishingAvailability({
  status,
}: {
  status: PlatformAvailability | undefined;
}): JSX.Element {
  const studioDryRun = status?.studioShortsMode === "DRY_RUN";
  return (
    <Panel aria-labelledby="studio-publishing-title">
      <div className={styles.sectionHeading}>
        <h3 id="studio-publishing-title">Studio publishing</h3>
        {status && <Badge tone="info">{studioDryRun ? "Dry run only" : "Export only"}</Badge>}
      </div>
      <p>
        {!status
          ? "Publishing availability could not be confirmed."
          : studioDryRun
            ? "Scheduled Shorts are simulated. Nothing is uploaded to YouTube."
            : "You can export Shorts. Live uploads from Studio are unavailable."}
      </p>
      {status && (
        <details className={styles.details}>
          <summary>Legacy upload settings</summary>
          <p>
            Legacy render uploads:{" "}
            {status.legacyUploadMode === "LIVE"
              ? "Live upload configured"
              : status.legacyUploadMode === "DRY_RUN"
                ? "Dry run only"
                : status.legacyUploadMode === "UNAVAILABLE"
                  ? "Unavailable"
                  : "Mode not reported"}
          </p>
        </details>
      )}
    </Panel>
  );
}

type AccountLoad = {
  state: "loading" | "ready" | "failed";
  retry: () => void;
};

function useInitialAccountLoad(load: () => Promise<void>): AccountLoad {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    load: typeof load;
    attempt: number;
    state: "ready" | "failed";
  }>();
  useEffect(() => {
    let active = true;
    const finish = (state: "ready" | "failed"): void => {
      if (active) setResult({ load, attempt, state });
    };
    void load().then(
      () => finish("ready"),
      () => finish("failed"),
    );
    return (): void => {
      active = false;
    };
  }, [load, attempt]);
  return {
    state: result?.load === load && result.attempt === attempt ? result.state : "loading",
    retry: () => setAttempt((current) => current + 1),
  };
}

function oauthFeedback(code: string): string {
  switch (code) {
    case "STATE_EXPIRED":
      return "This connection request expired. Start a new connection from this page.";
    case "STATE_INVALID":
      return "We couldn’t verify this connection request. Start again from this page.";
    case "ACCESS_DENIED":
      return "YouTube access wasn’t granted. Start again and allow access if you want to connect.";
    case "PLATFORM_NOT_CONFIGURED":
      return "YouTube connection isn’t configured. Ask your ReelFurnace administrator for help.";
    default:
      return "We couldn’t finish connecting to YouTube. Try connecting again. If it still fails, ask your ReelFurnace administrator for help.";
  }
}

function useConnectFeedback(
  notify: ReturnType<typeof useNotify>,
  setNotice: (value: string) => void,
): void {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("oauthError");
    if (code) setNotice(oauthFeedback(code));
    else if (params.has("connected"))
      notify({ tone: "success", title: "YouTube account connected." });
  }, [notify, setNotice]);
}
