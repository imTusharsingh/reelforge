"use client";
import { useEffect, useState, useSyncExternalStore, type JSX, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Alert, Button, StateMessage } from "./ui/primitives";
import { AuthForm } from "./auth-form";
import { PublicHome } from "./public-home";
import { Studio } from "./auth-studio";
import { AuthSession } from "./auth-session";
import { WorkspaceSetup } from "./workspace-setup";
export function AuthWorkspace({ children }: { children: ReactNode }): JSX.Element {
  const pathname = usePathname();
  const { replace } = useRouter();
  const authEntry = pathname === "/sign-in" || pathname === "/create-account";
  const [session] = useState(() => new AuthSession());
  const state = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  useEffect(() => {
    void session.load();
  }, [session]);
  const returningToStudio = authEntry && state.view === "studio";
  useEffect(() => {
    if (returningToStudio) replace("/");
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
