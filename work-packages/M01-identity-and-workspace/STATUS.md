# M01 Status - Identity & Workspace

- **State:** INTEGRATED
- **Assigned session/editor:** Codex implementation session
- **Branch/worktree:** `main` (PR #4)
- **Last updated:** 2026-11-05
- **Reviewer:** Core Architect/Reviewer
- **Approved commit:** `519b3ab2bd6a81a516c66d21036051edb9c54894`

## Current objective
Authenticate users and enforce workspace-scoped access for all user-owned data.

## Scope summary (2026-11-05)
M01 owns first-party authentication, user lifecycle, workspace CRUD/archive/default selection, workspace membership and owner/editor/viewer authorization, protected-request workspace context, scoped repository helpers, revocation/logout, and structured auth events. Dependencies are the integrated M00 monorepo, NestJS API bootstrap, shared contracts, and the existing Prisma `User`, `Workspace`, `WorkspaceMembership`, and `WorkspaceRole` baseline. Likely changes are confined to `apps/api/src/modules/identity` and `apps/api/src/modules/workspace`, additive Prisma schema/migration changes, module-local tests, this status file, and the append-only work log. No conflict was found in the authoritative documents; the auth IdP remains unchosen, so this implementation uses first-party credentials as explicitly required by the assignment. Invitations, social OAuth, billing, and channel permissions remain out of scope.

## Task checklist
- [x] M01-T01: T01 Implement first-party password authentication and user lifecycle.
- [x] M01-T02: T02 Implement workspace create/read/update/archive and default workspace selection.
- [x] M01-T03: T03 Implement membership lookup and owner/editor/viewer role enforcement; invitations deferred.
- [x] M01-T04: T04 Implement authentication guard and verified workspace context propagation.
- [x] M01-T05: T05 Add workspace-scoped repository helpers and access-denial tests.
- [x] M01-T06: T06 Implement secure session hashing, logout/revocation, and persisted auth events.


## Files changed
- `apps/api/package.json`, `apps/api/src/app.module.ts`, `apps/api/src/modules/identity/**`, and `apps/api/src/modules/workspace/**`.
- `packages/database/prisma/schema.prisma` and additive migration `20261105130000_identity_workspace`.

## Commands and evidence
- `git switch -c work/m01-identity-and-workspace`: passed; branch created from `main` at `773c1792dc9369172e8431944d979754dc9a1b30`.
- `corepack pnpm install` with Node `v24.22.2` and pnpm `12.16.1`: passed; lockfile updated.
- `corepack pnpm install --frozen-lockfile`: passed; lockfile current.
- `corepack pnpm lint`: passed.
- `corepack pnpm format:check`: passed; all matched files use Prettier code style.
- `corepack pnpm typecheck`: passed across all workspaces; Prisma Client 7.10.1 generated.
- `corepack pnpm test`: passed; 4 files / 12 tests.
- `corepack pnpm build`: passed across all workspaces.
- `corepack pnpm db:validate`: passed; schema valid.
- `corepack pnpm db:migrate:deploy` using `.env.example` at `127.0.0.1:5432`: not passed; existing server rejected the placeholder credentials (`P1000`).
- `corepack pnpm db:migrate:deploy` using disposable PostgreSQL 18.6 at `127.0.0.1:55432`: passed; all 3 migrations applied, then container stopped.
- Clean-tree typecheck: removed `packages/database/dist`; frozen install and typecheck passed, with API generating Prisma before compiling.

## Contract/schema proposals
- Additive schema change pending Core review: password credentials, hashed sessions with revocation/expiry, structured auth events, workspace archive timestamp, and user default workspace relation.

## Blockers / risks / unknowns
- No known verification blocker remains. The required clean-tree typecheck and migration checks passed.

## Next exact action
Phase 1 continues with M02 (Channel & Brand Management) when Minu assigns it. No further M01 implementation in this chore.

## Handoff notes
Implementation evidence remains in the sections above. Integration is recorded in the note below.

## Integration note
Minu approved M01 at `519b3ab2bd6a81a516c66d21036051edb9c54894` (written COMMENT approval, review 5789945311). The repository owner merged PR #4 at `4944f5d74200c65cbcca99405cf680245946201a`. This chore records that integration only. The checklist and command evidence above are unchanged. The scope summary's "IdP remains unchosen" line is the pre-approval implementation note; ADR-014 records the first-party choice that landed. The schema proposal above is the change included in that merge, not a new proposal.

## Reviewer decision
- APPROVED by Minu (written COMMENT approval / review 5789945311) at `519b3ab2bd6a81a516c66d21036051edb9c54894`; merged by owner via PR #4 at `4944f5d74200c65cbcca99405cf680245946201a`.

## Google sign-in feature handoff (2026-12-05)

Feature branch `feat/google-signin`, based on `7e5bb06`. Implementation pending review. The API verifies GIS ID tokens and links subjects transactionally. The Studio button and One Tap enter the existing password-session and workspace onboarding flow. Password registration and `GET /auth/me` are unchanged from `main`. This assignment adds API runtime configuration, shared signup and suspension checks, and the additive `20261205060000_google_signin` migration. The historical M01 review above applies to the earlier work.

Changed files across the feature branch and review fixes:

- `./` — `.env.example`, `README.md`, `compose.yaml`, `pnpm-lock.yaml`
- `apps/api/` — `package.json`
- `apps/api/src/modules/admin/` — `admin.http.integration.test.ts`
- `apps/api/src/modules/identity/` — `auth.guard.ts`, `csrf.middleware.ts`, `google-account.ts`, `google-verifier.test.ts`, `google-verifier.ts`, `google.http.integration.test.ts`, `identity.controller.ts`, `identity.http.integration.test.ts`, `identity.module.ts`, `identity.postgres.integration.test.ts`, `identity.service.test.ts`, `identity.service.ts`, `signin-deployment.test.ts`, `signin-policy.ts`
- `apps/api/src/modules/release-gate/` — `release-gate.http.integration.test.ts`
- `apps/api/src/modules/runs/` — `runs.controller.ts`, `runs.events.postgres.integration.test.ts`, `runs.events.test.ts`, `runs.events.ts`, `runs.fixture.ts`, `runs.transport.integration.test.ts`
- `apps/web/components/` — `account-screen.tsx`, `auth-form.tsx`, `auth-mounted.test.ts`, `auth-session.ts`, `auth-workspace.tsx`, `google-sign-in.test.ts`, `google-sign-in.tsx`
- `apps/web/features/account/verification/` — `fixtures.ts`
- `apps/web/lib/` — `api.ts`, `csrf.ts`, `session-policy.ts`
- `docs/` — `DECISION_LOG.md`, `GOOGLE_SIGN_IN.md`, `WORK_LOG.md`
- `packages/contracts/src/` — `identity.ts`
- `packages/database/prisma/migrations/20261205060000_google_signin/` — `migration.sql`
- `packages/database/prisma/` — `schema.prisma`
- `work-packages/M01-identity-and-workspace/` — `STATUS.md`

The operator owns Google Cloud setup, a real-browser deployment smoke test, and the commit and review.

### Scoped verification

Implementation estimate 100%, pending review and a configured browser smoke. Checks used `PGTZ=UTC` and only the operator-designated `reelforge_google_test` database on port 55434.

- `createdb -w -h 127.0.0.1 -p 55434 -U postgres reelforge_google_test` and `pnpm db:migrate:deploy` succeeded. The database was initially absent.
- `MIGRATION_BASE_REF=origin/main-fixes pnpm db:check-migrations` passed with 71 ordered migrations.
- `pnpm --filter @reelforge/database typecheck`, `pnpm --filter @reelforge/api typecheck`, and `pnpm --filter @reelforge/web typecheck` each exited 0.
- `pnpm vitest run apps/api/src/modules/identity/google-verifier.test.ts apps/api/src/modules/identity/google.http.integration.test.ts apps/web/components/google-sign-in.test.ts` passed, 28 tests in three files. RSA keys and Google responses were local fixtures.
- `pnpm exec oxfmt --write` and `pnpm exec oxfmt --check` on the changed TypeScript, TSX, JSON, YAML and Markdown paths succeeded. The check reported 20 matched files under the repository's ignore rules.
- `pnpm exec oxlint --deny-warnings` on the changed TypeScript and TSX files reported four missing explicit return types, in the two effect cleanup callbacks and the test router and pathname mocks. All four annotations were added. Lint was run once as requested.


### Round 1 review, 2026-12-05

The owner authorized Google sign-in and its schema and configuration scope in project chat. See [ADR-030](../../docs/DECISION_LOG.md#adr-030--google-sign-in-alongside-first-party-passwords). Core review of the implementation and the existing migration remains pending.

Round 1 verification used the designated PostgreSQL database and Redis DB 2 with `PGTZ=UTC`. Regression cases were written before their fixes. Checks ran once at the end, so there is no observed pre-fix test run. The deployment and ADR tests check the recorded settings and cross-references. The product owner's approval comes from project chat and requires human review.

- `pnpm exec oxlint --deny-warnings` on the changed TypeScript and TSX paths exited 0.
- `pnpm exec oxfmt --check` on the changed paths exited 0, with 37 matched files.
- `pnpm --filter @reelforge/contracts typecheck`, `pnpm --filter @reelforge/web typecheck`, and `pnpm --filter @reelforge/api typecheck` each exited 0.
- The following command exited 0, with 109 tests passing across 14 files in 7.43 seconds.

```sh
pnpm vitest run \
  apps/api/src/modules/admin/admin.http.integration.test.ts \
  apps/api/src/modules/identity/google-verifier.test.ts \
  apps/api/src/modules/identity/google.http.integration.test.ts \
  apps/api/src/modules/identity/identity.http.integration.test.ts \
  apps/api/src/modules/identity/identity.postgres.integration.test.ts \
  apps/api/src/modules/identity/identity.service.test.ts \
  apps/api/src/modules/identity/signin-deployment.test.ts \
  apps/api/src/modules/runs/runs.events.postgres.integration.test.ts \
  apps/api/src/modules/runs/runs.events.test.ts \
  apps/api/src/modules/runs/runs.transport.integration.test.ts \
  apps/api/src/modules/workspace/workspace.membership-role.test.ts \
  apps/web/components/auth-mounted.test.ts \
  apps/web/components/google-sign-in.test.ts \
  apps/api/src/modules/release-gate/release-gate.http.integration.test.ts
```

The existing additive migration suffices. Next review should include the operator's real-browser smoke through the deployed ingress.


### Round 2 review, 2026-12-06

Scope was narrowed to keep `main` behaviour. Changes: no workspace on password or Google signup (existing onboarding creates it, so there is no setup flag or wizard change); `/auth/me` keeps the v1 profile shape and `GET /auth/me/sign-in-methods` is a new authenticated route (admin and release-gate route inventories updated); event streams re-check session, suspension, membership in the stream's workspace and archival before each batch; sign-in and sign-out are announced to other tabs, which drop identity-scoped views and re-establish identity; a failed Google config request is distinguished from a disabled provider, with a retry guarded by the session generation; JWKS rotation joins an in-flight refresh before the cooldown; a credential-free logout is a side-effect-free success and cookie-authenticated logout keeps CSRF.

Checks ran once on the touched files against a fresh disposable PostgreSQL (port 55440, database `reelforge_google_test`) and Redis DB 2 (port 56412), with `PGTZ=UTC`. The earlier 55434 instance was not reachable.

