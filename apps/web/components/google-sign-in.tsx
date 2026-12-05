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
    options: { type: "standard"; size: "large"; text: "signin_with" },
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
        id.renderButton(element, { type: "standard", size: "large", text: "signin_with" });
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
    <div style={{ minHeight: 40 }}>
      <div ref={button} />
      {error && (
        <>
          <p role="status">{error}</p>
          <button type="button" onClick={retry}>
            Retry Google sign-in
          </button>
        </>
      )}
    </div>
  );
}
