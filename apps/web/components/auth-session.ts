import { ApiError, api, type Workspace } from "../lib/api";
import {
  isAlreadyInvalidSession,
  resolveCurrentRequest,
  sessionFailureMessage,
} from "../lib/session-policy";
type SessionState = {
  view: "auth" | "onboarding" | "studio";
  workspaces: Workspace[];
  selected: Workspace | null;
  booting: boolean;
  google: { clientId: string | null; failed: boolean };
  sessionError: string;
  logoutError: string;
};
/** Tells other tabs (via a storage event) that the signed-in identity changed. */
function announce(key: "reelforge.signIn" | "reelforge.signOut"): void {
  try {
    window.localStorage.setItem(key, crypto.randomUUID());
  } catch {
    /* Storage may be blocked; other tabs then notice on their next request. */
  }
}
/** Per-mounted-boundary session controller. Generation fences discard stale workspace responses. */
export class AuthSession {
  private state: SessionState = {
    view: "auth",
    workspaces: [],
    selected: null,
    booting: true,
    google: { clientId: null, failed: false },
    sessionError: "",
    logoutError: "",
  };
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  public readonly snapshot = (): SessionState => this.state;
  public readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(patch: Partial<SessionState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  private clear(signedOut = false): void {
    const expected = ++this.generation;
    window.localStorage.removeItem("reelforge.activeWorkspace");
    this.update({
      workspaces: [],
      selected: null,
      view: "auth",
      booting: false,
      google: { clientId: null, failed: false },
    });
    // Only a signed-out visitor is offered Google sign-in; the form never waits for it.
    if (signedOut) void this.loadGoogleConfig(expected);
  }
  /** Publishes the config only if this signed-out view is still the current one. */
  private async loadGoogleConfig(expected: number): Promise<void> {
    let google: SessionState["google"];
    try {
      google = { clientId: (await api.googleConfig()).clientId, failed: false };
    } catch {
      google = { clientId: null, failed: true };
    }
    if (expected === this.generation && this.state.view === "auth") this.update({ google });
  }
  public readonly retryGoogleConfig = async (): Promise<void> => {
    if (this.state.view !== "auth") return;
    this.update({ google: { clientId: null, failed: false } });
    await this.loadGoogleConfig(this.generation);
  };
  private async refresh(expected: number): Promise<Workspace[] | null> {
    try {
      const items = await resolveCurrentRequest(
        api.listWorkspaces(),
        () => this.generation,
        expected,
      );
      if (items !== null) this.update({ workspaces: items });
      return items;
    } catch (error) {
      if (
        this.generation === expected &&
        (isAlreadyInvalidSession(error) || (error instanceof ApiError && error.status === 403))
      ) {
        const fresh =
          this.state.booting && !window.localStorage.getItem("reelforge.activeWorkspace");
        this.clear(isAlreadyInvalidSession(error));
        this.update({
          sessionError:
            error instanceof ApiError && error.status === 403
              ? "Your workspace access was denied."
              : fresh
                ? ""
                : sessionFailureMessage(error),
        });
        return null;
      }
      throw error;
    }
  }
  public readonly load = async (): Promise<void> => {
    const expected = this.generation;
    try {
      const items = await this.refresh(expected);
      if (items === null) return;
      const selected = items.find(
        (item) => item.id === window.localStorage.getItem("reelforge.activeWorkspace"),
      );
      const only = selected ?? (items.length === 1 ? items[0] : undefined);
      this.update(only ? { selected: only, view: "studio" } : { view: "onboarding" });
    } catch (error) {
      if (expected !== this.generation) return;
      this.update({
        view: "auth",
        sessionError:
          error instanceof ApiError ? error.message : "Check your connection and try again.",
      });
    } finally {
      if (expected === this.generation) this.update({ booting: false });
    }
  };
  public readonly authenticated = async (): Promise<void> => {
    announce("reelforge.signIn");
    this.update({ sessionError: "", google: { clientId: null, failed: false } });
    const expected = ++this.generation;
    try {
      const items = await this.refresh(expected);
      if (items && expected === this.generation) {
        if (items.length === 1) this.update({ selected: items[0]!, view: "studio" });
        else this.update({ view: "onboarding" });
      }
    } catch (error) {
      if (expected === this.generation)
        this.update({
          sessionError: `Your session is active, but workspaces could not be loaded: ${error instanceof ApiError ? error.message : "Something went wrong. Try again."}`,
        });
    }
  };
  public readonly choose = (workspace: Workspace): void => {
    this.generation++;
    window.localStorage.setItem("reelforge.activeWorkspace", workspace.id);
    // Onboarding can return a newly created workspace before the next list request.
    const workspaces = this.state.workspaces.some((item) => item.id === workspace.id)
      ? this.state.workspaces.map((item) => (item.id === workspace.id ? workspace : item))
      : [...this.state.workspaces, workspace];
    this.update({ workspaces, selected: workspace, view: "studio" });
  };
  public readonly switchWorkspace = (): void => {
    this.generation++;
    this.update({ selected: null, view: "onboarding" });
  };
  /**
   * Another tab changed the signed-in account. Drop identity-scoped views immediately and
   * re-establish the current identity (its workspaces) before Studio is enabled again.
   */
  public readonly identityChanged = async (): Promise<void> => {
    if (this.state.view === "auth") return this.retry();
    this.generation++;
    this.update({ selected: null, workspaces: [], booting: true });
    await this.load();
  };
  public readonly signedOutElsewhere = (): void => {
    if (this.state.view !== "auth") this.clear(true);
  };
  public readonly retry = async (): Promise<void> => {
    const expected = ++this.generation;
    this.update({ sessionError: "", google: { clientId: null, failed: false }, booting: true });
    try {
      const items = await this.refresh(expected);
      if (items && expected === this.generation) {
        if (items.length === 1) this.update({ selected: items[0]!, view: "studio" });
        else this.update({ view: "onboarding" });
      }
    } catch (error) {
      if (expected === this.generation)
        this.update({
          sessionError:
            error instanceof ApiError ? error.message : "Something went wrong. Try again.",
        });
    } finally {
      if (expected === this.generation) this.update({ booting: false });
    }
  };
  public readonly logout = async (): Promise<void> => {
    this.update({ logoutError: "" });
    try {
      await api.logout();
      announce("reelforge.signOut");
      this.clear(true);
    } catch (error) {
      if (isAlreadyInvalidSession(error)) {
        announce("reelforge.signOut");
        this.clear(true);
      } else this.update({ logoutError: sessionFailureMessage(error) });
    }
  };
}
