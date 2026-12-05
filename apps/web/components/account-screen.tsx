"use client";

import { useNotify } from "./ui/notifications";
import { AccountEmailForm } from "./account-email-form";
import { useEffect, useState, type FormEvent, type JSX } from "react";
import { Alert, Badge, Button, Field, Panel, StateMessage } from "./ui/primitives";
import { ApiError, api } from "../lib/api";
import { useStudioAccount } from "./studio-resources";
import { useResource } from "./ui/use-resource";

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429 || error.code === "TOO_MANY_ATTEMPTS") {
      return "Too many attempts. Try again later.";
    }
    if (error.status === 401 && error.code === "INVALID_CREDENTIALS") {
      return "Current password is incorrect.";
    }
    if (error.status === 401) {
      return "Your session has expired. Sign in again.";
    }
    if (error.status === 400) {
      return error.message || "Check the form and try again.";
    }
    return error.message || "The request could not be completed.";
  }
  return "Something went wrong. Try again.";
}

function ProfilePanel(): JSX.Element {
  const notify = useNotify();
  const { data: me, loading, error: loadError, retry } = useStudioAccount();
  const [displayName, setDisplayName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (me) setDisplayName(me.displayName ?? "");
  }, [me]);

  const save = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    setError("");
    const trimmed = displayName.trim();
    if (!trimmed || trimmed.length > 80 || /[\p{Cc}]/u.test(trimmed)) {
      setError("Use 1–80 characters without control characters for your display name.");
      return;
    }
    setSaving(true);
    try {
      const result = await api.updateMe(trimmed);
      retry();
      setDisplayName(result.displayName ?? "");
      notify({ tone: "success", title: "Profile updated." });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <Panel>
        <StateMessage kind="loading" description="Loading your account…" />
      </Panel>
    );
  }

  if (!me && loadError) {
    return (
      <Panel>
        <Alert tone="danger" title="Could not load your account">
          {loadError}
        </Alert>
      </Panel>
    );
  }

  return (
    <Panel>
      <p className="rf-eyebrow">Profile</p>
      <h2>Account details</h2>
      <dl className="rf-account-email">
        <dt className="rf-cluster">
          Email address <Badge>Read only</Badge>
        </dt>
        <dd>{me?.email ?? "Unavailable"}</dd>
      </dl>
      <p className="rf-field-hint">Your sign-in email can’t be changed here.</p>
      {error && (
        <Alert tone="danger" title="Profile not updated">
          {error}
        </Alert>
      )}
      <form className="rf-form" onSubmit={save} noValidate>
        <Field
          id="account-display-name"
          label="Display name"
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
          maxLength={80}
          autoComplete="name"
        />
        <Button type="submit" loading={saving}>
          Save profile
        </Button>
      </form>
    </Panel>
  );
}

function PasswordPanel(): JSX.Element {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    setError("");
    setSuccess("");
    if (newPassword.length < 12) {
      setError("New password must be at least 12 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("New password and confirmation must match.");
      return;
    }
    setBusy(true);
    try {
      const result = await api.changePassword(currentPassword, newPassword);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setSuccess(
        `Password changed. ${result.revokedSessions} other ${
          result.revokedSessions === 1 ? "session was" : "sessions were"
        } signed out.`,
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel>
      <p className="rf-eyebrow">Security</p>
      <h2>Change password</h2>
      <p className="rf-muted">
        Use at least 12 characters. Changing your password signs out other sessions.
      </p>
      {error && (
        <Alert tone="danger" title="Password not changed">
          {error}
        </Alert>
      )}
      {success && (
        <Alert tone="success" title="Password changed">
          {success}
        </Alert>
      )}
      <form className="rf-form" onSubmit={submit} noValidate>
        <Field
          id="current-password"
          type="password"
          label="Current password"
          value={currentPassword}
          onChange={(event) => setCurrentPassword(event.target.value)}
          autoComplete="current-password"
        />
        <Field
          id="new-password"
          type="password"
          label="New password"
          hint="Use at least 12 characters."
          value={newPassword}
          onChange={(event) => setNewPassword(event.target.value)}
          autoComplete="new-password"
        />
        <Field
          id="confirm-new-password"
          type="password"
          label="Confirm new password"
          value={confirmPassword}
          onChange={(event) => setConfirmPassword(event.target.value)}
          autoComplete="new-password"
        />
        <Button type="submit" loading={busy} disabled={busy}>
          Change password
        </Button>
      </form>
    </Panel>
  );
}

export function AccountScreen(): JSX.Element {
  // Password settings stay visible unless the API positively reports that this account has
  // no password (Google-only). While loading, or against an API without the endpoint, the
  // existing password-account behaviour is unchanged.
  const { data: methods } = useResource(api.signInMethods);
  const passwordSettings = methods?.password !== false;
  return (
    <section className="rf-account-page" aria-labelledby="account-heading">
      <p className="rf-eyebrow">Account</p>
      <h2 id="account-heading">Profile and security</h2>
      <p className="rf-lede">Manage your profile and keep your account secure.</p>
      <div className="rf-account-grid">
        <ProfilePanel />
        {methods?.google && (
          <Panel>
            <h2>Sign-in method</h2>
            <p>
              {methods.password
                ? "Google or your password"
                : "Sign in with Google to access this account."}
            </p>
          </Panel>
        )}
        {passwordSettings && (
          <>
            <PasswordPanel />
            <Panel>
              <h2>Change email address</h2>
              <AccountEmailForm mode="change" />
            </Panel>
          </>
        )}
      </div>
    </section>
  );
}
