# Google sign-in

1. In Google Cloud Console, open Google Auth Platform for the Studio project. Configure the OAuth consent screen, branding, support email and audience. If the external app is in testing, add the Google accounts that will test it.
2. Under Clients, create an OAuth 2.0 client of type **Web application**. Add both **Authorized JavaScript origins**: `http://localhost:3000` and `https://130-210-25-53.sslip.io`. Add each additional deployment's exact browser origin. Leave Authorized redirect URIs empty for the GIS popup and One Tap credential flow.
3. Apply the database migration. Set `GOOGLE_OAUTH_WEB_CLIENT_ID` on the API to the client ID and set `WEB_APP_ORIGIN` to the Studio origin for that deployment. Restart or recreate the API with the new environment. Compose forwards the client ID to the API. Prebuilt Docker, Oracle and static Studio deployments read the same value through the same-origin `GET /api/v1/auth/google/config` route. This flow needs only the public ID. YouTube publishing has its own client settings and callback.
4. Open `/sign-in` or `/create-account` in a signed-out browser. Choose **Sign in with Google** or use One Tap if the browser offers it. Check that a returning account sees its own workspaces and that a new account reaches the same first-workspace onboarding as a password signup.

## Account linking

The API accepts a first Google link or signup only for a verified Gmail address (`gmail.com` or `googlemail.com`) or a verified address whose domain matches the signed Google Workspace `hd` claim. An existing password account must already have locally verified its email. An unverified local user can complete mailbox recovery through **Forgot password?**, choose a replacement password, then sign in with Google again. Recovery invalidates old sessions and challenges. Linking preserves the current password, sessions, and pending challenges. Google-only users sign in through GIS.

A returning Google subject opens its original account even if its email changes. Studio keeps the local email. A new Google account is created like a password account on `main`: the user, with no workspace. The existing onboarding creates the first workspace and channel. `GET /auth/me` keeps its v1 shape; `GET /auth/me/sign-in-methods` reports `{ password, google }` for Account settings, which shows password settings unless the API confirms the account has no password. [Google verification guidance](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token) · [ADR-030](DECISION_LOG.md#adr-030--google-sign-in-alongside-first-party-passwords)

Leaving `GOOGLE_OAUTH_WEB_CLIENT_ID` empty disables Google sign-in. `AUTH_SIGNUP_ENABLED=false` closes new registrations for both sign-in methods. A non-null `users.suspended_at` blocks sign-in, session access and further run-event batches. Sign-out can still revoke the session. Drain older API instances before relying on suspension.

## Ingress, CDN and browser headers

For node404, set `WEB_APP_ORIGIN=https://130-210-25-53.sslip.io`. Requests reach the API through Studio's same-origin proxy behind the HTTPS ingress. Restrict Studio to the ingress and the API to its intended private callers. Configure the public Caddy ingress to discard visitor-supplied forwarding headers and derive the client address from its connection. If an ALB precedes Caddy, restrict Caddy ingress to that ALB, use ALB append mode, and have Caddy resolve the chain right-to-left from trusted ALB peers. Forward the resolved address to Studio. Preserve the browser's original `Origin`. [Caddy proxy headers](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#headers) · [ALB forwarding modes](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/x-forwarded-headers.html)

Set `API_TRUSTED_PROXIES` to the comma-separated IPs or dedicated CIDRs of the actual proxy hops in the sanitized chain, starting with the Studio peer connecting to the API. Include Caddy or ALB peers only where they remain in that chain. Use ingress-only subnets or fixed addresses. Verify two clients have separate login quotas and that a visitor-supplied forwarded address cannot change the charged client. Local Compose defaults to the loopback browser origin and an empty proxy-trust setting.

Configure any CDN to bypass caching for `/api/v1/auth/*`. Forward cookies `reelforge_session`, `reelforge_csrf`, and `g_csrf_token`, the `Origin` and `X-CSRF-Token` headers, the request body and each response `Set-Cookie` header. Keep authenticated API and event-stream responses private and uncached.

Add these sources to the site's existing CSP directives. If the deployment enforces COOP, use `Cross-Origin-Opener-Policy: same-origin-allow-popups` on the auth pages for the non-FedCM popup flow. [Google browser setup](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)

| Directive | GIS source |
| --- | --- |
| `script-src` | `https://accounts.google.com/gsi/client` |
| `frame-src` | `https://accounts.google.com/gsi/` |
| `connect-src` | `https://accounts.google.com/gsi/` |
| `style-src` | `https://accounts.google.com/gsi/style` |
