# Architecture Decision Log

This log is append-only. An approved decision may be superseded by a later approved entry; never rewrite history silently.

## ADR-001 - Modular monolith with independent worker process

- **Status:** APPROVED BASELINE
- **Decision:** NestJS modular monolith, separate API and worker processes, domain modules, no microservices in v1.
- **Reason:** Keeps module ownership clear while avoiding early distributed-systems complexity.
- **Consequence:** Modules must communicate through approved services/events and cannot share arbitrary internal code.

## ADR-002 - TypeScript monorepo and selected stack

- **Status:** APPROVED BASELINE
- **Decision:** pnpm workspaces, Next.js frontend, NestJS backend, PostgreSQL, Prisma, Redis/BullMQ, S3-compatible storage, FFmpeg.
- **Consequence:** Root tooling and central database schema are Core-owned. Versions are pinned.

## ADR-003 - Multi-tenant workspace boundary

- **Status:** APPROVED BASELINE
- **Decision:** Workspace is the tenant boundary. Multiple channels per workspace. User roles in v1: owner, editor, viewer. Team invitations are deferred.
- **Consequence:** Every user-owned record and query is workspace-scoped and tested against cross-tenant access.

## ADR-004 - YouTube before Instagram

- **Status:** APPROVED BASELINE
- **Decision:** YouTube is the first publishing and analytics connector. Instagram is the next connector after the YouTube vertical slice is stable. TikTok and Facebook Reels are out of v1.
- **Consequence:** Social modules must expose a platform-neutral adapter contract; no platform-specific assumptions in core publishing logic.

## ADR-005 - Human approval is default

- **Status:** APPROVED BASELINE
- **Decision:** Manual review is default. Per-channel auto-publish may be enabled only when hard gates pass and the configured score threshold is met.
- **Consequence:** A quality score cannot override rights, safety, technical, permission, or policy hard gates.

## ADR-006 - Deterministic orchestration

- **Status:** APPROVED BASELINE
- **Decision:** BullMQ and explicit state machines in v1. LLMs generate structured content but do not choose arbitrary tools or state transitions.
- **Consequence:** Every job is typed, idempotent, observable, retry-bounded, and persisted.

## ADR-007 - AI provider abstraction and no fake runtime integrations

- **Status:** APPROVED BASELINE
- **Decision:** All model/media capabilities sit behind provider-neutral interfaces. Runtime adapters must perform real configured provider work or fail clearly. No fake success path.
- **Consequence:** Offline tests may use fixtures/stubs at test seams, but that is not integration proof. Live calls require explicit authorization and budget.

## ADR-008 - Layered versioned configuration

- **Status:** APPROVED BASELINE
- **Decision:** platform -> workspace -> channel -> genre -> series -> character -> video override. Lock system/safety/rights settings. Store immutable snapshots per generation.
- **Consequence:** Prompt changes do not rewrite historical generation context.

## ADR-009 - Recommendations do not auto-mutate channel settings in v1

- **Amended by:** ADR-026 (bounded scoring weights and format mix).

- **Status:** APPROVED BASELINE
- **Decision:** Learning engine produces evidence-linked recommendations. User approval is required before changing strategy/configuration.
- **Consequence:** Learning is controlled and auditable; no reinforcement loop that silently changes behavior.

## ADR-010 - No live provider calls in normal development or CI

- **Status:** APPROVED BASELINE
- **Decision:** App startup, migrations, seeds, health checks, unit/contract tests, and CI do not call paid/side-effecting external APIs. Live verification is a separately authorized operator action.
- **Consequence:** Test fixtures prove local logic, not external integration. Production readiness requires explicit live evidence when authorized.

## ADR-011 - v1 non-goals

- **Amended by:** ADR-028 (official-data trend discovery clarification).

- **Status:** APPROVED BASELINE
- **Decision:** No competitor scraping, visual workflow builder, full video timeline editor, comments/DM automation, subscription billing, custom model training, TikTok, or Facebook Reels in v1.
- **Consequence:** Proposals for these features go to a later release unless the owner explicitly re-scopes v1.

## ADR-012 - Approved dependency and CI version pins

- **Status:** APPROVED (Core Reviewer Minu; recorded as part of M00 integration). Proposed partial supersession for build and quality-tool pins: ADR-029. Scope outside that proposal is unchanged.
- **Decision:** Keep the following exact dependency and CI pins from the approved M00 status:

| Component | Version |
|---|---|
| Node.js (LTS) | 24.22.2 |
| pnpm | 12.16.1 |
| Next.js | 16.4.5 |
| React / React DOM | 19.3.1 |
| NestJS common/core/platform-express | 12.3.3 |
| Express / @types/express | 5.3.0 / 5.0.6 |
| BullMQ | 6.6.0 |
| Prisma CLI / Client / PostgreSQL adapter | 7.10.1 |
| node-postgres (pg) | 8.23.1 |
| Zod | 4.6.7 |
| TypeScript | 6.0.3 |
| Vitest | 5.1.0 |
| ESLint / typescript-eslint | 10.14.0 / 8.72.1 |
| Prettier | 3.9.10 |
| @types/node / @types/react / @types/react-dom | 24.19.2 / 19.3.0 / 19.3.0 |
| reflect-metadata / RxJS | 0.2.2 / 7.8.2 |
| PostgreSQL CI service | 18.6 |

CI pins verified on integrated `main` in `.github/workflows/ci.yml`: runner `ubuntu-24.04`; `actions/checkout@v7`; `pnpm/action-setup@v6` with `version: 12.16.1`; and `actions/setup-node@v7` with `node-version-file: .node-version` and `cache: pnpm`.
- **Consequence:** Later modules must not bump these versions without a Core-approved ADR and lockfile change.

## ADR-013 - Owner-only merge and process-based main protection

- **Status:** APPROVED (owner direction, 2026-11-05).
- **Decision:** Keep the repository private. GitHub branch-protection enforcement is unavailable or unused on the current free plan, so protection is process-based:
  1. Only the repository owner merges to `main`.
  2. Every PR requires Minu's written approval on the PR before merge.
  3. Coding bots and implementer sessions never push to `main` and never merge PRs.
- **Consequence:** Task prompts and reviews must restate these rules; Minu refuses to approve work that violates them. If the repository becomes public or moves to a plan or organization that supports enforced protection, Minu will add real branch rules.

## ADR-014 - First-party email/password credentials and hashed server sessions

- **Status:** APPROVED (Core Reviewer Minu; recorded as part of M01 integration).
- **Decision:** v1 authentication is first-party email and password. Passwords are stored as scrypt hashes. Login and registration set an HTTP-only `reelforge_session` cookie. The server stores only a hash of the session token; sessions expire and are revocable on logout. Authentication outcomes are persisted as auth events. Commercial identity providers (Clerk, Auth0, and Cognito) are not adopted for v1.
- **Reason:** This is the identity design delivered in M01 and accepted by Minu's written approval of PR #4 at `519b3ab2bd6a81a516c66d21036051edb9c54894`. No earlier ADR recorded the choice.
- **Consequence:** Later modules use the M01 principal, hashed session, and workspace membership boundary. Adopting a commercial identity provider requires a later ADR.

## ADR-015 - Channel configuration snapshots and destination intents

- **Status:** APPROVED (Core Reviewer Minu; recorded as part of M02 integration).
- **Decision:** Channel configuration is persisted in immutable `ChannelConfigSnapshot` versions selected by the channel's `activeSnapshotId` pointer. Publishing destinations in M02 are stored as configuration references/intents only; OAuth credentials and live platform linking remain owned by M12.
- **Consequence:** Downstream modules can select and inspect durable channel configuration without coupling M02 to social-provider credentials or live platform APIs.

## ADR-016 - Immutable character/asset versions and the M04 storage boundary

- **Status:** APPROVED (Core Reviewer Minu; recorded as part of M04 integration at `110fbc0f0f4925f062815dbca68b6b9d666abd33`, merged via PR #10 at `c0a408d9572011c3b0d66e6b6704d722477dc275`).
- **Decision:** M04 delivers these durable boundaries:
  1. Publishing a character creates an immutable `CharacterVersion`; reference packages resolve exact pinned character versions and exact asset versions with SHA-256 checksums. Published versions and reference packages are not rewritten in place.
  2. Assets are append-only version chains with checksum, license/rights metadata, and usage references; a new version supersedes rather than mutates prior bytes.
  3. Binary media goes through a storage port. M04 ships only the local filesystem adapter, and unimplemented drivers such as `s3` fail loudly. A production S3-compatible adapter remains owned by M10/`packages/media`.
  4. Starter characters (`starter-nova`, `starter-atlas`) use project-authored CC0-1.0 placeholder PNG bytes embedded in code, with rights metadata seeded by migration; there are no downloads or provider-generated starter assets.
  5. M03 `characterGroupRefs` remain opaque IDs; M04 does not automatically rewrite or sync them when M04 assignments change.
- **Reason:** These choices are what M04 implemented and what Minu approved on PR #10. No earlier ADR recorded them.
- **Consequence:** Generation jobs consume immutable references rather than mutable asset records. Changing versioning/rights semantics or adding production object storage requires a later ADR. The open Prisma Client / Nest ESM boot follow-up is an engineering gap, not a decision resolved by this ADR.

## ADR-017 - M16 orchestration Core decisions and M17/M18 parallel plan

- **Amended by:** ADR-027 item 2 (script wait only at L1).

- **Status:** APPROVED (Core Reviewer Minu; recorded as part of the M16 integration closeout after PR #29 was approved at `1fbe818174ebdfd87218ca5d68e3ad5f6ff17e5c`, review `5839211545`, and squash-merged at `602183aeed1f2fe9fa086cf819f86fc7de07bb72`).
- **Decision:**
  1. `ioredis` 5.11.1 is pinned in `apps/api` and `apps/worker` as the Redis client for BullMQ 6.6.0 (ADR-012). A set but unreachable `REDIS_URL` fails loudly; an unset `REDIS_URL` stays NOT_CONFIGURED.
  2. A generated run's script step waits (polled, up to 72 h) for human M07 script approval before scene media, because M09 refuses unapproved scripts. This follows ADR-005 (human approval by default).
  3. M17 and M18 are implemented in parallel worktrees with fixed migration timestamps: M17 `20261116010000`, M18 `20261117010000`. M17 merges first; M18 then rebases onto it.
  4. M18 provides the real `BudgetPolicyPort` adapter. Until it is bound, scheduled runs stay blocked with `BUDGET_POLICY_UNAVAILABLE`; manual runs are allowed.
- **Consequence:** Changing the Redis client, removing the script approval wait, or changing the M17/M18 migration order requires a later ADR.

## ADR-018 - M17 intake cursor and M18 paid-call budget reservation

- **Status:** APPROVED (Core Reviewer Minu; recorded as part of the M17+M18 integration closeout. M17 PR #32 was approved at `9e8b9d6fb02bef5fa280f7ae001f21f3e19f7a29`, review `5839978742`, and squash-merged at `f0feccd0be9d4052e8484b5ea8214aa239f95a8b`. M18 PR #31 was approved at `6c49a4b878126e3d1a3639d1db4ab0db8944c79c`, review `5842769674`, and squash-merged at `7e862fec80e5f7524ecc6cfdc0ef62165a410e5e`.)
- **Decision:** These record review decisions already approved on PR #32 and PR #31; no new policy.
  1. M17 notification intake uses a strict `(ts, id)` keyset with no stall branch. A fresh cursor starts at `now - settle` and does not replay history unless `intakeBackfill` is set. The settle window assumes source transactions commit within ~5 s and clock skew stays under ~30 s (M17 residual R1).
  2. M18 paid script and scene-media calls reserve through M18 **before** the provider is called. A failed call that was already dispatched is charged at its estimate. Only a provably not-dispatched call is released. If the budget policy throws, the M16 scheduler marks the slot `SKIPPED` / `BUDGET_POLICY_ERROR`.
  3. ADR-017 item 4 is done: the real `BudgetPolicyPort` adapter (M18 `UsageBudgetPolicy`) is bound. Unconfigured budgets still block scheduled runs and allow manual ones.
- **Consequence:** Replaying intake history by default, calling a paid provider before an M18 reservation, or treating a dispatched failure as free requires a later ADR.

## ADR-019 - M19 admin, emergency stop, audit and observability Core rulings

- **Status:** APPROVED (Core Reviewer Minu; recorded as part of the M19 integration closeout. M19 PR #34 was approved at `e5938e1484972afaf4125f6396646b9fb4483b20`, review `5843747594`, and squash-merged at `3da846e10bc8b682639a32c46bcefc9f529f6e0b`.)
- **Decision:** These record the M19 "Core decisions requested" that Minu approved on PR #34; no new policy.
  1. "Admin" is the workspace **OWNER** (ADR-003). No new role and no platform-operator role. The only platform-wide control is the GLOBAL emergency stop, which is set by operator environment (`REELFORGE_EMERGENCY_STOP`) only and cannot be set over HTTP.
  2. The emergency stop goes through the M19 decorator in front of the M18 `BudgetPolicyPort` adapter, plus one step-boundary pause in M16 `processJob` that reuses `PAUSED` / `pausedReason` (no new M16 state). Analytics metric reads and social OAuth connect are not blocked; `WAITING_EXTERNAL` polls, M13 reconcile and sweeps keep running.
  3. Audit history is the append-only `audit_events` table (no FKs; triggers reject UPDATE/DELETE/TRUNCATE), fed by one global HTTP interceptor. Guard-level 401s are covered by M01 `auth_events`, not by `audit_events`.
  4. No new observability dependency (OTel SDK deferred to a future pin). `/ops/metrics` is token-gated (`OPS_METRICS_TOKEN`) and returns 404 when unset.
  5. A single `/health` route with `probe=liveness|readiness`; readiness gates on Postgres only.
  6. Admin views are API-only and OWNER-only, workspace-scoped.
  7. The CI dependency-audit step (`pnpm audit --prod --audit-level high`) is approved in principle, to land as a separate `ci.yml` chore PR.
- **Consequence:** Adding an admin/operator role, setting the GLOBAL stop over HTTP, making audit rows mutable or deletable, adding an observability dependency, or adding readiness dependencies beyond Postgres requires a later ADR. M19-T07 retention/deletion/export, including audit retention, stays open until the retention ADR is decided.

## ADR-020 — Issue #69 process cleanup and controlled integration

- **Status:** Owner process decisions recorded by the explicit #80 closeout assignment (2026-11-13); this documentation PR still requires independent Minu review. This entry does not approve its own PR or authorize a merge.
- **Basis:** Issue #69 process proposal [6822481475](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6822481475), Minu's independent gate decision [6831915757](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6831915757), scoped release [6832504863](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6832504863), implemented gates [#72](https://github.com/imTusharsingh/reelforge/pull/72), and the owner's #80 assignment.
- **Decisions:**
  1. Independent Minu review of the exact current head is required before merge. Implementers do not self-review, approve or merge. Green CI does not substitute for acceptance evidence or review.
  2. The separately authorized integrator uses squash-only merges after checking current head/base, review, required CI and unresolved blockers. Existing historical non-squash merges are not rewritten. Update branches by merging main; never force-push.
  3. ci.yml and PROJECT_STATE changes belong in dedicated chore PRs. Keep one task/pack per PR and do not bundle those files into feature implementation.
  4. Secret scanning is mandatory and participates in Required CI; failure, skip or cancellation cannot be treated as success. Process Policy remains a separate required procedural integration check. Dependency audit findings are report-only, while unavailable/error outcomes remain visible and require disposition.
  5. Keep exact dependency pins, read-only CI credentials, no live provider calls in tests/startup/CI, and no committed .env/.local-*/.vscode. The staged pre-commit hook from #98 supplements CI; run pnpm install after merging main.
- **Enforcement limits:** The repository is now public. This session verified that GitHub metadata still permits merge commits and rebase merges as well as squash; it did not change settings or establish branch-protection enforcement. Squash-only and independent review therefore remain mandatory process requirements even where repository settings permit bypass. #72 documents the trusted-base policy check and residual integration obligations.
- **Consequence:** ci.yml/PROJECT_STATE work and E2E CI wiring require a separate reviewed chore PR; live-provider/release approvals, #78's paid-operation work and #79's browser evidence remain distinct gates.

## Pending decisions before affected implementation

These are implementation-specific choices, not permission to invent behavior:

1. **Actual AI provider vendors/models:** select only after capability, commercial terms, region/data handling, output rights, quality, rate limits, and cost are compared. M08/M09 must not claim a provider is supported before this review.
2. **Email sender:** choose only if email notifications are enabled; in-app notifications can ship independently.
3. **Hosting/cloud region and production KMS:** confirm before production deployment.
4. **Data retention durations:** owner must approve retention/deletion policy before production media/analytics data accumulates.

Each pending decision must be resolved in an ADR before the affected production block is approved.

## ADR-021 — M08 paid-operation boundary and M18 accounting

- **Status:** ARCHITECTURE ACCEPTED, revision 2; implementation NOT authorized by this record.
- **Exact accepted contract:** [preserved CC-69-A-01 / ADR-021 revision 2](proposals/issue-69-a/frozen/CC-69-A-01_ADR-021.md), [posted text #6832104336](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6832104336).
- **Independent acceptance:** [minu-the-reviewer #6832215027](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6832215027). The revision-2 amendment controls conflicting earlier proposal wording. Original PENDING headers are preserved submission history.
- **Decision:** M08 owns the paid-operation boundary; M18 owns transaction-aware reservation/authorization/settlement. Persist exact READY non-dispatch classification and atomic T2 dispatch claim. Unclaimed READY expiry produces zero false spend, while dispatched uncertainty remains conservatively covered; same-key uncertain replay never redispatches. Preserve M07 manual policy. A-POL-01 requires new M06/M11/M15 paths to fail closed without M18 authorization.
- **Conditions:** Actual crash/expiry/lock/commit-ambiguity tests T21-13..19 and all remaining acceptance evidence are mandatory. Exact source, schema and SQL require their downstream gates; no implementation result is claimed.

## ADR-022 — Conservative M17 publishing intake and bounded recovery

- **Status:** ARCHITECTURE ACCEPTED; implementation NOT authorized by this record.
- **Exact accepted contract:** [preserved CC-69-A-02 / ADR-022](proposals/issue-69-a/frozen/CC-69-A-02_ADR-022.md), [posted text #6831936692](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6831936692).
- **Independent acceptance:** [minu-the-reviewer #6832033899](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6832033899).
- **Decision:** Owner A-POL-02 accepts scoped conservative intake limitations; retain no eventual-delivery, published_at acknowledgement or active broker-DLQ guarantee. Use validated M13-owned reads, poison-page blocking, bounded OWNER diagnostics/fingerprint replay with transactional audit, durable origin/marked legacy correlation, and prospective attempt-specific final failures. Preserve v1 wire contracts and ordinary cursor behavior.
- **Conditions:** Demonstrate tenant/role/range/fingerprint denial, replay/audit atomicity, duplicate resistance, late-commit and malformed-event handling, owning-service boundaries and zero publication invocation during replay. Diagnostics describe only scanned committed rows and current receipt state, not universal delivery.

## ADR-023 — Non-destructive schema reconciliation and A persistence

- **Status:** SCHEMA ARCHITECTURE/INVENTORY ACCEPTED, revision 2; exact executable SQL NOT APPROVED.
- **Exact accepted contract:** [preserved CC-69-A-03 / ADR-023 revision 2](proposals/issue-69-a/frozen/CC-69-A-03_ADR-023.md), [posted text #6832104919](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6832104919).
- **Independent acceptance:** [minu-the-reviewer #6832215027](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6832215027), following directional acceptance in #6832033899.
- **Decision:** S1 RESTRICT; preserve S2 creator FKs, S3 defaults, sixteen S4 physical FK names and five S5 index names/uniqueness. Add only accepted operation state/link/check inventory and nullable publishing correlation fields. Cross-table accounting invariants belong to M08/M18 transactions, not ordinary row CHECKs.
- **Conditions:** Separate independent exact-SQL and lock/validation review before execution; fresh/populated-upgrade proof, previous migration checksums, tenant/workspace cascade behavior, SQL-only trigger/CHECK/partial-index preservation and empty executable diff. The inherited 84-line diff and [SQL proposal](proposals/issue-69-a/SQL_REVIEW_PROPOSAL.txt) are NOT authorized migrations. Recheck future timestamp before creation.

- **Exact SQL adverse review:** SQL v1 is **REQUEST CHANGES / NOT APPROVED**, per [Minu #6832724919](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6832724919). [SQL-01 disposition #6832990843](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6832990843) resolves the S1 cascade hypothesis only for the reproduced graph; distinct hard-delete policy and SQL-02–04 remain open. See the [current SQL outcome](proposals/issue-69-a/SQL_REVIEW.md). Architecture acceptance is unchanged; no migration/application release follows.

## ADR-024 — Compatible audit paging and fatal-process safety

- **Status:** ARCHITECTURE ACCEPTED; implementation NOT authorized by this record.
- **Exact accepted contract:** [preserved CC-69-A-04 / ADR-024](proposals/issue-69-a/frozen/CC-69-A-04_ADR-024.md), [posted text #6831937795](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6831937795).
- **Independent acceptance:** [minu-the-reviewer #6832033899](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6832033899).
- **Decision:** Opt-in exact PostgreSQL timestamp/UUID audit cursor, unchanged array and legacy before semantics, no multi-request snapshot promise; trusted stop uses fenced existing PAUSED state; narrow first-stop 409; Prisma/path redaction; transactional audit seam; handler-first heavy worker import; bounded best-effort fatal flush with accepted proposed default 2,000 ms, not a durability guarantee.
- **Conditions:** Real child-process import/stalled-sink fault injection, timer/redaction/tenant/cursor tests, cancellation/attempt fencing, no new workflow state and preserved safe reconciliation. No executed application verification is claimed.

## ADR-025 — OpenAI provider adapters and paid dispatch policy

- **Superseded:** ADR-026 replaces the provider strategy; image/TTS retirement is staged for V2. Historical implementation details below remain for audit.

- **Status:** IMPLEMENTATION AUTHORIZED for PR2 of issue #65 by [Core decisions #6850114340](https://github.com/imTusharsingh/reelforge/issues/65#issuecomment-6850114340). Production live smoke and release remain owner-approved gates. This record states the models, cost units, limits, and async behavior actually wired.
- **Decision:** OpenAI is the only real provider. Text uses Chat Completions (`POST /v1/chat/completions`, JSON object mode) for idea proposal, script generation, quality review, and insight narrative. The model is `OPENAI_TEXT_MODEL`, default `gpt-4.1-mini` (still accepted by Chat Completions; shutdown announced for 2027-01-14). Images use `POST /v1/images/generations` with `output_format: "png"`, size `1024x1536`, and no `response_format` (GPT image models always return base64 and reject that legacy field). The model is `OPENAI_IMAGE_MODEL`, default `gpt-image-2.6-sunburst`. `gpt-image-1` shut down on 2026-10-23, so it is not the default and there is no runtime fallback to it. Speech uses `POST /v1/audio/speech` with `response_format: "mp3"`. The model is `OPENAI_TTS_MODEL`, default `gpt-4o-mini-tts` (Speech API; shutdown announced for 2027-01-06). No vendor fallback and no per-request model substitution are permitted.
- **Video:** The adapter implements the documented Videos API: `POST /v1/videos` (JSON, `seconds` of `4`, `8`, or `12`, size `720x1280`), `GET /v1/videos/{id}` every 5 seconds, then `GET /v1/videos/{id}/content`. Submit is bounded at 30 seconds, each poll and the content download at 30 seconds, and the whole attempt at 15 minutes. The provider job id is stored before polling. A later retry polls that id and does not submit again. A submit that times out before any id is returned reuses the first attempt's `Idempotency-Key`. As of 2026-11-13 OpenAI's deprecation schedule lists the Videos API and `sora-2` as shut down on 2026-09-24 with no replacement. Per D2 this record does not switch vendors. Video stays on `NotConfiguredVideoProvider` unless `OPENAI_VIDEO_MODEL` is set explicitly; there is no silent `sora-2` default. Setting that variable opts into the historical contract and can spend money on a provider rejection.
- **Binding:** `OPENAI_API_KEY` is read only when `NODE_ENV` is not `test`. An empty key, or any key during tests, keeps every `NotConfigured*` binding. Startup, health, CI, and migrations do not call OpenAI. Image generation does not accept character reference images. Reference-image scenes fail before a paid image call.
- **Budget and idempotency:** Every paid call still uses M18 `reservePaidCall` before the network call, then the M08 ledger and `finishPaidCall`. The reservation key remains `m08:<correlationId>`. Replay is HTTP 409 `PAID_CALL_REPLAYED` and does not call the provider again. There is no automatic paid retry. `finishPaidCall` uses `dispatched: false` only when the provider was provably not called, including adapter validation that returns before `fetch`. A timeout or other failure after `fetch` starts is uncertain and is charged at the preflight estimate.
- **Cost units:** `costModel.amount` is major-unit USD, the same unit M08 stores and M18 converts with `decimalToMinor` (USD exponent 2, rounded up). Conservative preflight estimates are text `2`, image `10`, TTS `1`, and video `100` USD per request. Provider-reported cost stays null until a usage reconciliation exists, so a dispatched call with unknown actual cost is charged at that estimate. A null estimate still refuses dispatch.
- **Validation and secrets:** Responses are schema, media, or provenance checked. Adapters do not fabricate request ids, job ids, bytes, or success. `OPENAI_API_KEY` matches the existing secret-name redaction (`_KEY`) and is never written to logs, review artifacts, or git. `.env.example` has an empty key and example model names only.
- **Testing:** Adapter tests use a fake `fetch`. `scripts/live-ai-smoke.mjs` runs only when `LIVE_AI_SMOKE=1` and a real key are both present, performs one Chat Completions call capped at 16 completion tokens, and is not part of `pnpm test` or CI. The owner must still authorize any live run.
- **Consequence:** With a non-empty key outside tests, idea, script, quality, insight, image, and TTS bind to OpenAI and are registered for budget preflight. Video binds only when `OPENAI_VIDEO_MODEL` is also set. Otherwise the existing `NotConfigured*` behavior is unchanged. `VIDEO_MEDIA` is a real `UsageCategory` enum value, so this change includes exactly one migration, `20261122010000_usage_category_video_media`.

### Issue #69(A) incorporation and remaining authority

[Manager A-DOC-01](https://github.com/imTusharsingh/reelforge/issues/69#issuecomment-6832566412) authorizes only this documentation route. Architecture acceptance is not a GitHub PR APPROVE or final application Gate 0 release. Reviewed documentation incorporation, separate exact-SQL acceptance, shared-contract coordination with #65, and final Manager owned-path/application release remain required. ADR-020 is reserved for Workstream E; its omission here is intentional. PROJECT_STATE, WORK_LOG and package STATUS are not changed by this incorporation.


## ADR-026 — V1 provider strategy and cost envelope

- **Status:** Owner-directed LOCKED v2.0 plan, 2026-11-16; implementation PRs require independent official Minu review. Supersedes ADR-025's provider strategy.
- **Decision:** Gemini Omni 1.2 Flash is the primary video model; xAI Grok Imagine 1.5 is the fallback. Plan video generation at 720p with a $6 target and $8 hard cap per Short. The final delivery profile is 1080×1920, 24 fps, H.264; normalization preserves Gemini's 24 fps cadence. Default workspace allowances are $20/day and $180/month.
- **Dispatch:** Route by tier, capability fit, price and health. Fall back to xAI only on provider outage (circuit breaker on 5xx/timeouts). A content refusal gets one prompt rewrite, then NEEDS_HUMAN; never switch vendor on refusal. A 429 or spend-rate limit uses backoff and the per-provider concurrency limiter, never a vendor switch. On fallback, re-estimate remaining shots at fallback rates and drop the reshoot reserve if needed to stay at or below $8. Capability selection must be explicit and provider-neutral. Fallback never bypasses authorization, remaining budget, idempotency, rights or safety gates. These model choices are owner requirements, not claims of verified API compatibility or prices. V2 supplies adapters and independent capability evidence; Wave 0 makes no provider calls and adds no new adapters.
- **Transition:** Delete the dead OpenAiVideoProvider and all video binding/tests in Wave 0 (sora-2 shutdown: 2026-09-24). OpenAI text is a configurable fallback only. Existing OpenAI image/TTS remain until V2 replaces and removes them in the same PR. Empty GEMINI_API_KEY and XAI_API_KEY examples are configuration documentation, never credentials.
- **Amends ADR-009:** Permit bounded automatic adjustment of scoring weights and format mix only within explicit channel-approved minimum/maximum bounds and a fixed normalization policy. Record old/new weights, evidence, critic agreement and rollback provenance. Strategy, spend caps, autonomy and hard gates are outside this exception and still require approval. Missing bounds mean recommendations only. No tuning engine is implemented in Wave 0.
- **Consequence:** Seed/startup/health/tests remain offline under ADR-010; paid dispatch retains M08/M18 reservation semantics. No fabricated capabilities, success or cost reconciliation.

## ADR-027 — VideoRun state and BullMQ flows

- **Status:** Owner-directed LOCKED v2.0 plan, 2026-11-16; pending independent implementation review.
- **Decision:** VideoRun is the durable Postgres state machine; BullMQ flows coordinate dependency jobs. Do not introduce Temporal. Persist workspace/channel ownership, versioned brief, immutable reference versions, shots, step attempts, idempotency/correlation, provider jobs, run events and budget envelopes before orchestration work begins.
- **States:** PLANNING, SCRIPTING, SHOT_PLANNING, GENERATING, ASSEMBLING, CRITIC, AWAITING_APPROVAL, SCHEDULED, PUBLISHED, LEARNING, PAUSED_BUDGET, NEEDS_HUMAN, FAILED and CANCELED. Run states are separate from step-level attempt states.
- **Allowed transitions:** Initial → PLANNING → SCRIPTING → SHOT_PLANNING → GENERATING → ASSEMBLING → CRITIC → AWAITING_APPROVAL → SCHEDULED → PUBLISHED → LEARNING → terminal. Additional edges: CRITIC → GENERATING (reshoot); GENERATING → PAUSED_BUDGET → GENERATING; CRITIC → NEEDS_HUMAN → GENERATING; PLANNING → CANCELED; GENERATING → FAILED. Every transition is a server-side guarded update under ADR-006; LLMs never choose transitions. PAUSED_BUDGET blocks further paid dispatch; NEEDS_HUMAN requires an explicit decision. Persist attempts and event sequences across retries/restarts. The ADR-019 emergency stop blocks paid dispatch and step progression with a persisted pause reason; it does not add a run state or replace emergency-stop enforcement.
- **Compatibility:** pipeline.v2 is off by default. Wave 0 adds contracts and persistence beside the old flow only. V3 builds the orchestrator; V8 switches UI; T2 deletes the old flow. No orchestrator, agents, provider adapters or new UI ships in this foundation pack.
- **Amends ADR-017 item 2:** Script approval waits occur only at L1. L2/L3 progress without a separate script wait; L2 still requires final approval before publish. The historical GENERATION and 72-hour polling path is deprecated and removed by T2 after V3/V8 adoption.
- **Consequence:** Every new table is workspace-owned under ADR-003. Run state never grants permission to bypass the ADR-019 emergency stop, including resumed/retried VideoRuns. Broker state is never the sole source of truth.

## ADR-028 — Autonomy, first ten Shorts and publishing gates

- **Status:** Owner-directed LOCKED v2.0 plan, 2026-11-16; pending independent implementation review.
- **Decision:** L1 approves each stage (idea choice, script/shot list, final cut and publish slot). L2 approves before publish and is the default. L3 permits automatic publish only with configured thresholds and all hard gates passing. During a channel's first ten approved Shorts, L3 is unavailable: a requested L3 runs as L2; L1 and L2 are honored. After ten approved Shorts, always offer L3 with the critic-agreement score shown (recommended at 8/10 or better), requiring explicit opt-in. An L3 gate failure falls back to L2 for that run and lands in the approval inbox. Reaching ten never silently enables L3.
- **Counting:** Count approved Shorts per channel, not published uploads, generation attempts, retries or workspace totals. Store requested and effective autonomy separately and persist approvedShortsAtStart so the first-ten restriction is auditable.
- **Gates:** ADR-005 continues to require every rights, safety, technical, permission and policy hard gate plus the score threshold for auto-publish. Critic agreement informs the L3 offer and never replaces those gates. ADR-019's emergency stop applies to every VideoRun at paid dispatch and step boundaries, at all autonomy levels.
- **Amends ADR-011:** V10 discovery through official YouTube Data API data and Gemini Search grounding is not competitor scraping. The existing competitor-scraping exclusion and other product-v1 non-goals remain unchanged. V1 here is the foundations requirement, not a product-release scope expansion. Autonomy is governed by this ADR, with script waits only at L1; ADR-009's bounded scoring-weight/format-mix exception is defined in ADR-026.
- **Consequence:** Wave 0 persists these contracts/defaults; later requirements implement the offer, critic scoring and UI. No automatic publishing behavior is enabled by this ADR or by seeding.


## ADR-029 — Rust toolchain for build output and workspace quality checks

- **Status:** PROPOSED, pending independent review of [PR #165](https://github.com/imTusharsingh/reelforge/pull/165), tracked in [issue #164](https://github.com/imTusharsingh/reelforge/issues/164).
- **Supersedes:** The ESLint, typescript-eslint, and Prettier selections and pins in ADR-012 once approved and merged. All unrelated runtime, TypeScript, testing, database and CI pins in ADR-012 remain in force.
- **Decision:** Use Oxlint **1.95.0** and Oxfmt **0.80.0** for workspace lint and formatting. Preserve the existing TypeScript lint rules and size ceilings used by tracked code, 100-column formatting, and intentional single blank lines. Apply both Rust configuration files to the protected-path review policy. Use SWC **1.16.22** for Node JavaScript output, while TypeScript continues strict checking and declaration emission. Keep Next.js **16.4.5** on its Turbopack build, and use Rspack **2.3.4** only for the standalone browser fixtures. Preserve Node ESM, Nest injection metadata, and the source-map directive emitted by the build.
- **Alternatives:** Do not replace Next's App Router with Rsbuild or an experimental Next/Rspack integration. Biome passed the spacing probe but needed an opt-in for Nest parameter decorators; Oxfmt retained more of the existing style with less formatting churn.
- **Consequences:** The largest measured gain is lint and formatting time. Cold production build and uncompressed artifact sizes are documented in #164 and #165, including the increase in Node JavaScript size despite a small decrease in total Node dist size. Existing CI workflows, Prisma, Vitest, and Playwright remain in place. Future tooling pin changes still require independent Core approval and lockfile updates.

## ADR-026 implementation amendment — reporting provider retirement (PR #182)

Proposed for independent review. Workspace Gemini credentials and the workspace text model now power AI report narratives. This retires the configurable OpenAI text fallback previously used by performance intelligence. Existing installations using that fallback continue receiving deterministic reports and must configure a workspace Gemini key to regain AI narratives. Video outage routing to xAI is unchanged.

## ADR-030 — Google sign-in alongside first-party passwords

- **Status:** Product decision approved. Tushar Singh (product owner) requested and approved this addition on 2026-12-05 in the project chat for PR #188. Implementation and Core integration review remain pending.
- **Decision:** Extend ADR-014 with the optional GIS web button and One Tap. Verify the signed credential on the API with `jose`, then issue the existing hashed, revocable first-party session. A returning Google subject identifies its original account. A first link requires an authoritative Google email and an independently verified local email. An authoritative address may create an account when signup is open.
- **Authorized scope:** Identity and Studio authentication, the `google_identities` subject table, nullable `users.suspended_at`, migration `20261205060000_google_signin`, the API dependency and lockfile for `jose`, and Compose/runtime settings `GOOGLE_OAUTH_WEB_CLIENT_ID`, `AUTH_SIGNUP_ENABLED`, `WEB_APP_ORIGIN` and `API_TRUSTED_PROXIES`. A Google signup, like a password signup on `main`, provisions no workspace; the existing onboarding creates the first one. The v1 `/auth/me` contract is unchanged; sign-in methods are a separate authenticated endpoint. Suspension, logout, loss of membership and archival of the workspace cover established sessions and streaming reads.
- **Consequences:** Deploy the additive migration before the API. Leaving the client ID empty disables the integration. Identity linking grants no YouTube OAuth scopes. Core review of shared schema and root configuration is part of the PR #188 handoff. [Deployment and account policy](GOOGLE_SIGN_IN.md)
