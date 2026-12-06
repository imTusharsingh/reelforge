"use client";
import { useEffect, useEffectEvent, useRef, useState, type JSX } from "react";

type GoogleId = {
  initialize(options: {
    client_id: string;
    callback(response: { credential?: string }): void;
    auto_select: false;
    cancel_on_tap_outside: boolean;
    use_fedcm_for_prompt: boolean;
  }): void;
  renderButton(
    element: HTMLElement,
    options: {
      type: "standard";
      size: "large";
      text: "signin_with";
      shape: "rectangular";
      theme: "outline" | "outline_dark";
      width: string;
    },
  ): void;
  prompt(): void;
  cancel(): void;
};

const src = "https://accounts.google.com/gsi/client";
let loading: Promise<GoogleId> | undefined;

function googleId(): GoogleId | undefined {
  return (window as Window & { google?: { accounts?: { id?: GoogleId } } }).google?.accounts?.id;
}

function loadGoogle(): Promise<GoogleId> {
  const ready = googleId();
  if (ready) return Promise.resolve(ready);
  if (loading) return loading;
  loading = new Promise<GoogleId>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    const finish = (): void => {
      window.clearTimeout(timeout);
      script.onload = script.onerror = null;
      const api = googleId();
      loading = undefined;
      if (api) resolve(api);
      else {
        script.remove();
        reject(new Error("Google sign-in could not load."));
      }
    };
    const timeout = window.setTimeout(finish, 10000);
    script.onload = script.onerror = finish;
    document.head.append(script);
  });
  return loading;
}

function renderResponsiveButton(api: GoogleId, host: HTMLElement): () => void {
  const root = document.documentElement;
  let last = "";
  const render = (): void => {
    // Google permits at most 400px, even when the form has more room.
    const width = String(Math.min(host.clientWidth, 400));
    if (width === "0") return;
    const theme = root.dataset.theme === "light" ? "outline" : "outline_dark";
    const key = theme + width;
    if (key === last) return;
    host.replaceChildren();
    api.renderButton(host, {
      type: "standard",
      size: "large",
      text: "signin_with",
      shape: "rectangular",
      theme,
      width,
    });
    last = key;
  };
  render();
  const resize = new ResizeObserver(render);
  const appearance = new MutationObserver(render);
  resize.observe(host);
  appearance.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  return () => {
    resize.disconnect();
    appearance.disconnect();
  };
}

type GoogleSignInProps = {
  clientId: string | null;
  onCredential: (credential: string) => Promise<void>;
};

function useGoogleButton({ clientId, onCredential }: GoogleSignInProps): {
  button: React.RefObject<HTMLDivElement | null>;
  error: string;
  retry: () => void;
} {
  const button = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const submit = useEffectEvent(onCredential);
  useEffect(() => {
    const element = button.current;
    if (!clientId || !element) return;
    setError("");
    let active = true;
    let api: GoogleId | undefined;
    let stopObserving: (() => void) | undefined;
    void loadGoogle()
      .then((id) => {
        if (!active) return;
        api = id;
        id.initialize({
          client_id: clientId,
          auto_select: false,
          cancel_on_tap_outside: true,
          use_fedcm_for_prompt: true,
          callback: ({ credential }) => {
            if (!active) return;
            if (typeof credential === "string" && credential) void submit(credential);
            else setError("Google sign-in was interrupted. Please try again.");
          },
        });
        stopObserving = renderResponsiveButton(id, element);
        setError("");
        // Browsers may skip or dismiss One Tap. The rendered button stays available.
        try {
          id.prompt();
        } catch {
          /* One Tap is unavailable in this browser. */
        }
      })
      .catch(() => {
        if (active) setError("Google sign-in could not load. Check your connection and try again.");
      });
    return (): void => {
      active = false;
      stopObserving?.();
      api?.cancel();
      element.replaceChildren();
    };
  }, [clientId, attempt]);
  return { button, error, retry: () => retry((value) => value + 1) };
}

export function GoogleSignIn(props: GoogleSignInProps): JSX.Element | null {
  const { button, error, retry } = useGoogleButton(props);
  if (!props.clientId) return null;
  return (
    <div className="rf-google-sign-in">
      <div className="rf-google-sign-in-divider" aria-hidden="true">
        or
      </div>
      <div className="rf-google-sign-in-button" ref={button} />
      {error && (
        <>
          <p role="status">{error}</p>
          <button type="button" className="rf-text-button" onClick={retry}>
            Retry Google sign-in
          </button>
        </>
      )}
    </div>
  );
}
