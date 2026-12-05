"use client";
import { useEffect, useState, useSyncExternalStore, type JSX, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Alert, Button, StateMessage } from "./ui/primitives";
import { studioDestination } from "../lib/session-policy";
import { AuthForm } from "./auth-form";
import { PublicHome } from "./public-home";
import { Studio } from "./auth-studio";
import { AuthSession } from "./auth-session";
import { WorkspaceSetup } from "./workspace-setup";
function useSessionRestoration(session: AuthSession): void {
  useEffect(() => {
    void session.load();
    const identityElsewhere = (event: StorageEvent): void => {
      if (event.key === "reelforge.signIn") void session.identityChanged();
      else if (event.key === "reelforge.signOut") session.signedOutElsewhere();
    };
    window.addEventListener("storage", identityElsewhere);
    return (): void => window.removeEventListener("storage", identityElsewhere);
  }, [session]);
}

export function AuthWorkspace({ children }: { children: ReactNode }): JSX.Element {
  const pathname = usePathname();
  const { replace } = useRouter();
  const authEntry = pathname === "/sign-in" || pathname === "/create-account";
  const [session] = useState(() => new AuthSession());
  const state = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  useSessionRestoration(session);
  const returningToStudio = authEntry && state.view === "studio";
  useEffect(() => {
    if (returningToStudio) replace(studioDestination(window.location.search));
  }, [replace, returningToStudio]);
  if (state.booting || returningToStudio)
    return (
      <main className="rf-auth-page">
        <StateMessage
          kind="loading"
          description={returningToStudio ? "Opening Studio…" : "Checking your session…"}
        />
      </main>
    );
  if (state.view === "auth" && pathname === "/" && !state.sessionError) return <PublicHome />;
  if (state.view === "auth")
    return (
      <AuthForm
        key={`${pathname}:${state.sessionError ? "restore" : "auth"}`}
        initialMode={pathname === "/create-account" && !state.sessionError ? "register" : "signin"}
        googleClientId={state.google.clientId}
        googleConfigFailed={state.google.failed}
        onRetryGoogleConfig={session.retryGoogleConfig}
        onAuthenticated={session.authenticated}
        notice={
          state.sessionError && (
            <div className="rf-stack">
              <Alert tone="danger" title="Could not restore your session">
                {state.sessionError}
              </Alert>
              <Button tone="secondary" onClick={() => void session.retry()}>
                Retry workspace load
              </Button>
            </div>
          )
        }
      />
    );
  if (state.view === "onboarding" || !state.selected)
    return <WorkspaceSetup workspaces={state.workspaces} onSelected={session.choose} />;
  return (
    <Studio
      workspace={state.selected}
      onSwitch={session.switchWorkspace}
      content={children}
      onLogout={session.logout}
      logoutError={state.logoutError}
    />
  );
}
