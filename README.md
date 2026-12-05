# ReelFurnace

ReelFurnace is an AI production pipeline for YouTube Shorts. It turns a channel brief into a script and shot plan, generates keyframes with Gemini image models, and generates clips with Gemini Omni Flash. xAI Grok Imagine is the clip fallback when a pre-dispatch outage is confirmed and the fallback fits the budget. Gemini generates narration and music. ReelFurnace aligns captions to the narration locally and uses FFmpeg to assemble a vertical H.264/AAC video with burned-in captions. The Short then goes through review and approval before it can be exported or scheduled for a dry run.

Run and workspace budget caps govern paid calls. A PostgreSQL ledger records reservations and outcomes so uncertain submissions can be reconciled before another paid attempt. Native YouTube scheduling is dry-run-only. AI generation still uses configured providers and can incur charges. The repository and internal runtime identifiers still use `reelforge`.

## Architecture and project structure

ReelFurnace is a modular monolith with separate Studio, API, and worker processes. PostgreSQL is the source of truth for runs, provider attempts, budgets, and approvals. A queue delivers work; it does not decide whether a paid call may be sent.

### Default runtime (local and self-hosted beta)

```mermaid
flowchart LR
    User["Creator"] --> Web["Next.js Studio"]
    Web -->|"Same-origin API and run events"| API["NestJS HTTP API"]
    API -->|"Enqueue VideoRun"| Redis["Redis / BullMQ"]
    Redis --> Worker["VideoRun worker"]
    API --- DB["PostgreSQL: runs, attempts, budgets, approvals"]
    Worker --- DB
    API --- Storage["Shared persistent media: clips, exports, covers"]
    Worker --- Storage
    Worker --> Providers["Gemini; eligible xAI fallback"]
    Worker --> Render["Local alignment + FFmpeg"]
    Render --> Storage
    Web -->|"Approve, export, or schedule a simulation"| API
```

The API authenticates requests and scopes them to a workspace. The worker runs planning, narration, clip generation, assembly, and Critic without an open browser. Studio shows progress and the review state; the native Shorts path can export a final video and cover or schedule a dry run. A dry run never uploads to YouTube.

### Why the deployment architecture changed

The old layout assumed a running Next.js origin, Redis, a worker, and disk shared by the API and renderer. That remains the easiest setup to operate for a small beta, now reproducible with one Docker Compose command. The new, opt-in paths let a hosted deployment move static files, queued VideoRun work, and initial rendering onto services that can scale separately. The goal is to reduce **idle infrastructure cost**, not to make generation cheaper by substituting still images or lowering quality. Provider charges, PostgreSQL, media storage, and the remaining background worker still have costs. No cloud deployment or savings are implied by this PR.

- **Studio and API:** Next.js plus a full NestJS HTTP origin is the default. An optional static Studio uses the same authorized API on the same HTTPS origin. The full HTTP origin remains the beta recommendation for uploads, downloads, and streaming. The buffered Lambda HTTP adapter is experimental and is not the queue consumer.
- **Queue and recovery:** Redis/BullMQ remains the default. In opt-in outbox mode, PostgreSQL records a wake with run state and a relay sends a small pointer to SQS. Leases and replay checks keep duplicate delivery from authorizing another provider call. A background worker is still needed for discovery, notifications, publishing, and recovery sweeps.
- **Storage and rendering:** The default API and worker share a persistent disk. Optional private S3-compatible storage lets them share media without a mounted disk. Opt-in ECS/Fargate initial assembly reads pinned inputs and returns a verified result for the current render claim. Local FFmpeg is still the default, and Critic re-edits remain local. The render task's 30-minute deadline is not a limit on video duration or provider processing.

With all hosted options enabled, the VideoRun path is: static Studio → full HTTP API →
PostgreSQL outbox → relay and SQS → VideoRun consumer → private media storage and on-demand
initial render. The consumer and renderer write back to the same run; the hosted path does not
introduce another generation pipeline.

See the [hosted deployment design](docs/proposals/REELFURNACE_SERVERLESS.md) for configuration, IAM, recovery, and cutover details. Hosted options were rehearsed offline and still need production-like staging.

### What changed in the release candidate (PR #182)

- **Generation and spend:** The full-motion AI pipeline, captions, Critic, approval gates, and hard spend cap are retained. For explainers, measured narration can adjust the supported cut and shot timing before clips are purchased. An early budget check pauses before paid narration if even the cheapest supported cut cannot fit. The measured cut is priced again before paid clips. Saved receipts let eligible retries reuse accepted work; an uncertain submission is reconciled instead of being blindly resent.
- **Workspace control:** Owners configure their provider keys and models in Settings. New runs pin credential versions and model choices so edits in Settings do not silently change accepted work. Server-side provider-key and model overrides are no longer used for new runs. Missing credentials block paid generation.
- **Studio and delivery:** Onboarding, navigation, themes, the guided tour, run progress, approval, and usage views were updated. The final video and cover are retained together; stable signing keys make authorized artifact links work across API and worker instances. Native YouTube scheduling stays dry-run-only.
- **Review and rollout:** [PR #182](https://github.com/imTusharsingh/reelforge/pull/182) consolidates the Studio, pipeline, and server changes for Minu. Review the default Compose path, the migration and queue cutover order, credential and spend isolation, recovery under duplicate delivery, and signed media access. Before enabling a hosted option, verify HTTPS and OAuth origins, private media permissions, and recovery after interruption. Before public beta, rehearse a database and media restore and verify one explicitly capped end-to-end run.

For review evidence, see the [native ARM64 Compose rehearsal](https://github.com/imTusharsingh/reelforge/actions/runs/46867852001)
and [CI on the runtime baseline before this README update](https://github.com/imTusharsingh/reelforge/actions/runs/47299761513).
The offline rehearsal reached approval with fixture providers and real rendered media. It does not
verify a production deploy, a paid generation run, or a live YouTube upload.

| Path                                                 | Responsibility                                                                               |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `apps/web`                                           | Next.js studio for briefs, generation, review, and publishing. Proxies `/api/v1` to the API. |
| `apps/api`                                           | NestJS HTTP API, domain services, and pipeline handlers shared with the worker.              |
| `apps/worker`                                        | Default BullMQ VideoRun consumer, plus recovery and background jobs.                         |
| `packages/contracts`, `packages/database`            | Shared schemas and types, Prisma client, and PostgreSQL migrations.                          |
| `packages/ai-providers`, `packages/social-providers` | AI adapters and social platform connectors.                                                  |
| `packages/config-engine`, `packages/media`           | Configuration and prompt resolution, media utilities, and FFmpeg helpers.                    |
| `packages/observability`, `packages/shared`          | Logging, metrics, tracing, and shared utilities.                                             |
| `docs/`, `work-packages/`, `prompts/`                | Architecture, decisions, work assignments, and contributor workflows.                        |
| `.github/workflows/`, `scripts/`, `e2e/`             | CI, repository checks, and end-to-end tooling.                                               |

## Prerequisites

- **Node.js >=24.22 and <25** (reference version 24.22.2) and **pnpm 12.16.1**, pinned in [.node-version](.node-version) and [package.json](package.json).
- **PostgreSQL 17.12+** and **Redis 8.0.2+**. CI uses PostgreSQL 18.6 and Redis 8.2.3. Configure the database role or server timezone as UTC for API and worker sessions. Check `SHOW TimeZone` on both connection URLs. Channel publishing timezones are independent. Redis is needed to dispatch and process VideoRuns. Docker is optional for running the local services and required by the end-to-end runner.
- **FFmpeg and FFprobe** with a build that includes the `libx264` and `aac` encoders and the `subtitles` filter (libass). Install the fontconfig CLI (`fc-list`) and fonts that cover your caption languages.
- **Python 3** with **aeneas 1.7.3.0** and **eSpeak** with voice data on `PATH` for local forced alignment. Set `ALIGNMENT_PYTHON_PATH` to the interpreter that has aeneas installed if it differs from `python3`. For a tested installation use a Python 3.10 venv, NumPy 1.26.4, setuptools 59.8.0 and the no-build-isolation recipe in the media runtime guide. The API and worker check the local media tools at startup. [Media runtime details](apps/api/src/modules/scene-media/MEDIA_PIPELINE.md)

## One-command local stack (Docker Compose)

From the repository root with Docker running:

```sh
docker compose --env-file /dev/null up --build --wait
```

Open **http://localhost:3000** (or set `REELFURNACE_WEB_PORT` before starting).
The stack starts private Postgres and Redis, applies migrations, then starts the
API, worker and Studio. Only Studio is published, on loopback. No host `.env`
is needed. Named volumes retain local database state, media and generated
development keys. Publishing is dry-run, discovery and paid text are off, and
no AI keys are loaded. Register a local test account.

Stop with `docker compose --env-file /dev/null down`. This keeps test data.
Only remove the volumes if you intentionally want to erase the local stack.

## Quick start without Compose

Run these steps from the repository root.

1. Install the workspace dependencies.

   ```sh
   pnpm install --frozen-lockfile
   ```

2. Copy the environment template on first setup and edit your local copy. Keep credentials in your local environment.

   ```sh
   cp .env.example .env
   ```

   These variables are listed in [.env.example](.env.example).

   | Variables                                                                                      | Purpose                                                                                                                                                                                                                            |
   | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `DATABASE_URL`, `DIRECT_DATABASE_URL`, `REDIS_URL`                                             | PostgreSQL and Redis connections. Use a direct/session-mode endpoint for runtime advisory locks if the main connection uses transaction pooling. For migrations, give the migration job the direct endpoint as its `DATABASE_URL`. |
   | `API_TRUSTED_PROXIES`                                                                          | IPs or CIDRs of proxies trusted to supply client addresses.                                                                                                                                                                        |
   | `STORAGE_DRIVER`, `STORAGE_LOCAL_ROOT`, `ASSET_MAX_BYTES`                                      | Select local or S3-compatible storage and the upload limit. For local storage, share the root between the API and worker.                                                                                                          |
   | `REELFORGE_API_ORIGIN`, `WEB_APP_ORIGIN`                                                       | API origin for the Next.js proxy and browser origin for OAuth returns and origin checks.                                                                                                                                           |
   | `PROVIDER_KEY_ENCRYPTION_KEY`                                                                  | Encrypts workspace provider credentials saved in Settings.                                                                                                                                                                         |
   | `YOUTUBE_OAUTH_CLIENT_ID`, `YOUTUBE_OAUTH_CLIENT_SECRET`, `YOUTUBE_OAUTH_CALLBACK_URL`         | Google OAuth credentials and redirect URI for connecting a YouTube account.                                                                                                                                                        |
   | `SOCIAL_TOKEN_ENCRYPTION_KEY`, `PUBLISH_SESSION_ENCRYPTION_KEY`, `PUBLISH_DRY_RUN`             | Protect stored OAuth tokens and upload sessions, and control whether publishing uploads to YouTube.                                                                                                                                |
   | `RESEND_API_KEY`, `ACCOUNT_EMAIL_FROM`, `ACCOUNT_EMAIL_RELAY_URL`, `ACCOUNT_EMAIL_RELAY_TOKEN` | Optional account email delivery through Resend or an authenticated HTTPS relay.                                                                                                                                                    |

   Set `WEB_APP_ORIGIN` to `http://localhost:3000` for local browser requests. Add `REDIS_URL` for VideoRun queues and progress events and point it at your local Redis instance. Add `ALIGNMENT_PYTHON_PATH`, `FFMPEG_PATH`, or `FFPROBE_PATH` when you need to select specific local executables.

   Export your local settings in each Bash terminal before running commands.

   ```bash
   set -a
   source ./.env
   set +a
   ```

3. Start PostgreSQL and Redis. Use existing local services or start containers with the same images as the end-to-end runner. These Docker examples bind the services to loopback and use local-only database credentials.

   ```sh
   docker run --detach --name reelforge-postgres -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=reelforge -p 127.0.0.1:5432:5432 postgres:18.6-alpine
   docker run --detach --name reelforge-redis -p 127.0.0.1:6379:6379 redis:8.2.3-alpine
   ```

   The Redis container is reachable at `redis://127.0.0.1:6379/0`. If PostgreSQL port `5432` is occupied, use `127.0.0.1:55434:5432` as the port mapping and update the host port in `DATABASE_URL`. Re-export any changed settings before proceeding.

4. Once PostgreSQL is ready, apply the committed migrations and build the API, worker, and their workspace dependencies. The database build generates Prisma Client. Create your account and workspace in the studio after startup. There is no seed script.

   ```sh
   pnpm db:migrate:deploy
   pnpm --filter '@reelforge/worker...' build
   ```

5. Start each app in its own terminal with the environment exported.

   | App    | Command                                 | Default address                |
   | ------ | --------------------------------------- | ------------------------------ |
   | API    | `pnpm --filter @reelforge/api start`    | `http://localhost:3001/api/v1` |
   | Worker | `pnpm --filter @reelforge/worker start` | No HTTP listener               |
   | Web    | `pnpm --filter @reelforge/web dev`      | `http://localhost:3000`        |

   Open the studio, create a channel, and set up its brief. A workspace owner can add Gemini and xAI keys in the optional provider step after creating a channel, or skip it and add them under **Settings → Provider keys**. A Gemini key is required before queueing a Short. An xAI key is optional and enables the video fallback. Workspace-managed keys require `PROVIDER_KEY_ENCRYPTION_KEY`, a 32-byte key encoded as base64url. Workspace owners can review the supported models in **Settings → Provider keys**. ReelFurnace supplies the shipped defaults and snapshots the selection when a Short is queued.

The API and worker use only the current workspace’s saved AI provider keys, including in local development. Server environment keys and the old local opt-in are ignored. AI insight narratives also require a saved Gemini key.

**Upgrade from environment-based credentials:** Pause incoming generation (including scheduled discovery) while keeping the old workers and credentials available to finish existing runs and settle already submitted jobs. Check that none are waiting on a provider or on manual reconciliation before replacing the workers. Do not move an unresolved job to a different provider account or retry it as a new job. Keep `PROVIDER_KEY_ENCRYPTION_KEY` stable between deploys. Runs queued after the upgrade pin encrypted credential versions. Replacing or removing a key in Settings changes future runs without changing those versions. Let pre-upgrade runs settle before rotating their credentials. Do not revoke an original key at the provider until accepted jobs using it have been reconciled. Once the old workers are drained, deploy the API and worker together, and let workspace owners add their own keys before starting new paid work.

### PR #182 migration and credential rollout

Apply all 24 PR migrations in name order before starting the API, workers, relay or reaper. The original seven add provider key versions, workspace model settings, the run wake outbox, consumer leases, the render task journal, render reap backoff (`next_reap_at`) and bounded wake repair (`repair_attempts`). The remaining 17 are:

1. `20261204000000_validate_workspace_provider_models` validates the model CHECK in a separate transaction.
2. `20261204010000_render_and_text_recovery` atomically installs render adoption state, the recovery work table and its evidence trigger.
3. `20261204020000_bootstrap_text_recovery` queues one spool check for older journaled attempts (including owner-confirmed attempts), queues unapplied evidence and updates the two starter credits.
4. `20261204030000_bound_render_task_reconciliation` records when automatic ECS reconciliation has stopped without confirmed shutdown.
5. `20261204040000_director_collection_intents` records attempt-scoped collection intents so a director result saved during a database outage can be recovered.
6. `20261204050000_bound_text_recovery_work` bounds workspace recovery batches and lets later scans advance past unresolved entries.
7. `20261204060000_prepare_director_collection` separates preparations that cannot have read Gemini from authorized readers that may still return evidence.
8. `20261204070000_director_reader_identity` records authorized reader identities and durable cleanup work for applied copies.
9. `20261204080000_bound_render_cleanup` gives the ECS reaper a cleanup hold independent of the render coordinator.
10. `20261204090000_backfill_unarmed_text_preparations` restores missing work entries from interrupted previews without changing the sender's revision.
11. `20261204100000_authorize_render_replacement` records explicit owner authorization to replace the exact retired render attempt.
12. `20261205000000_preserve_render_retirement_origin` keeps an expired original eligible for final verification during replacement. Historical retirements with unknown authority remain fenced.
13. `20261205010000_park_dormant_text_recovery` removes idle director attempts from automatic sweeps and wakes them when new work arrives.
14. `20261205020000_render_replacement_decisions` binds replacement to an exact decision and clears grants that predate publication arbitration. It does not invalidate saved media.
15. `20261205030000_index_runnable_text_recovery` builds an ordered index with `dormant` in the equality prefix without blocking regular writes.
16. `20261205040000_verify_runnable_text_recovery_index` verifies the index's validity and exact definition before rollout.
17. `20261205050000_track_render_dispatch_authority` adds nullable dispatch authority without a historical rewrite. Only admissions created by the new coordinator start as provably unsent; existing NULL admissions remain ambiguous.

Migration 14 commits the metadata-only column additions before clearing only unbound preview grants. If the cleanup times out, the committed columns remain; resolve the failed migration as rolled back and retry the idempotent script. Keep a record of previously applied preview revisions; do not rewrite applied migration records. Migration 15 runs outside a transaction. Use a direct, session-mode migration connection configured with a short session `lock_timeout` (e.g. `PGOPTIONS='-c lock_timeout=5s'` for libpq clients), and plan capacity for a concurrent build. If interrupted, inspect `pg_index.indisvalid`, `indisready` and `pg_get_indexdef` in the target schema. If the new index is invalid or mismatched, drop **only** `text_recovery_work_runnable_oldest` using `DROP INDEX CONCURRENTLY` outside a transaction. If migration 15 was recorded as failed, resolve that step as rolled back and rerun deploy. If migration 15 was recorded as applied but 16 stopped on the catalog check, rebuild the index using the single SQL statement from migration 15, then resolve the failed migration 16 as rolled back and rerun deploy. Do not drop the original index or mark an invalid index applied.

Drain old workers and journal writers before migrating. If a transactional recovery migration times out, leave workers stopped, clear the lock contention and inspect `prisma migrate status`. For transactional steps, mark only the failed migration rolled back with `prisma migrate resolve --rolled-back <failed_migration_name>` and run deploy again. Do not mark a partial preview migration applied. Migration 17 is a single-column transaction. If the runner lost the commit acknowledgement, first inspect the actual target table's catalog while workers are stopped. If the column does not exist, resolve the failed step as rolled back and retry. If `dispatch_authorized` already exists as an ordinary, nullable `pg_catalog.bool` with no default, identity, or generated expression, the DDL committed: resolve **only migration 17** as applied, without touching its values, and continue. Any other definition is a mismatch; do not resolve or drop it. Use the [read-only migration-17 catalog check](infra/render-dispatch-column-preflight.sql) to verify the column definition with `pg_attribute` (`atttypid`, `attnotnull`, `atthasdef`, `attidentity` and `attgenerated`) against the schema-qualified `run_render_tasks` relation. Verify that the recovery trigger exists and that the bootstrap migration completed before starting workers. Monitor the recovery queue as its bounded passes drain the one-time backlog, including settlement for archived workspaces. Verify staged director results can be read by the recovery worker. For preview deployments, run the [one-time director copy inventory](apps/api/src/modules/usage-budget/TEXT_ATTEMPT_RECOVERY.md#inventory-applied-preview-director-copies). On AWS S3, deploy the applied-copy retention rule in [the media lifecycle policy](infra/s3-media-lifecycle.json) and grant the recovery role conditional object writes, version listing and tagging for the director collection keys. Do not expire pending or quarantined evidence or reader fences. See the [director recovery runbook](apps/api/src/modules/usage-budget/TEXT_ATTEMPT_RECOVERY.md#retire-an-interrupted-director-reader).

If upgrading a prerelease ECS deployment, pause admissions and drain the render workers, reaper, actual ECS renderer tasks **and outstanding storage writes**. Reconcile staged completions. Deploy the tested fence-aware renderer image, register an immutable digest-pinned task-definition revision and configure its writer declaration before reopening admissions. Verify the pinned definition, target container and image digest, and the new invocation in staging. See [the hosted deployment guide](docs/proposals/REELFURNACE_SERVERLESS.md) for role configuration and capability verification. An already-admitted attempt keeps its original identity and request. A legacy task is never assumed to honor the new publication fence.

Before enabling the new dispatch journal, stop old coordinators and let their RunTask exchanges drain. New admissions carry a versioned launch plan. Older coordinators may fall back to local rendering when they cannot parse it. Before rolling back to such a binary, keep workers and wake delivery stopped and verify there are **no unconsumed ECS assembly claims (including paused, failed or completed-but-unadopted attempts)** with the [read-only rollback check](infra/render-rollback-preflight.sql). It also reports any step that persists a run-scoped `runs/render-input/` or `runs/render-output/` key (an adopted final, a cover, or a paid input awaiting first admission); older binaries cannot parse those keys, so any such row means roll forward, not back. Resolve unconsumed claims under the current binary first; if that is not possible, keep the new coordinator stopped and roll forward rather than resume work on the old binary. The current worker persists possible dispatch before making the bounded ECS exchange; the final budget check and ECS exchange hold the run row lock for at most the request/transaction deadline, without any S3 operations in that lock. Budget holds on admitted renders preserve the stage and its output; resume after recording the credit. Never reclassify NULL or possible dispatch from a missing ARN or empty listing.

Owners can check the exact original without granting a charge. A check records proven shutdown when needed and preserves output; it does not close the publication slot. Explicit retirement records disposition without granting replacement. An independent owner decision authorizes arbitration; a worker can use that decision only while the run revision, exact predecessor and authorization are current. Stop or cancellation revokes it. Unreadable, conflicting or still-pending evidence stays held. An already-failed preview needs exact terminal evidence to reopen only its saved assembly. Where ECS no longer has that task, follow the audited operator recovery described below rather than guessing from absence.

**Audited recovery when ECS no longer returns a task.** From the deployed API build, run `node apps/api/dist/modules/usage-budget/text-attempt-ops.cli.js recover-render --proof <verified-audit.json> --apply` against the intended database. An authorized operator must independently verify the archived terminal record (for example, a retained ECS task-state event corroborated against the launch). The proof includes workspace, run, stage, attempt UUID, input SHA-256, admission time, task/cluster/definition ARNs, the original started-by UUID, operator and evidence reference, and the observed time and `STOPPED` status. Use `ecs-terminal-record` for the historical stopped failure. Exact replay is harmless; conflicts fail closed. This does not create a replacement grant. For a stopped modern writer, the same stop-only record preserves adoption eligibility. A missing ARN on an expired legacy admission can be bound only from independently corroborated exact launch evidence. If positive evidence proves that no request could have been dispatched throughout that admission's entire launch window, use `operator-legacy-non-dispatch` with a corroborating `independentReference` and `evidenceSha256`, no task ARN or fake STOPPED status. For a modern admission with the same positive evidence, use `operator-render-non-dispatch` and include the exact pinned writer image digest. An empty ECS listing is not evidence of non-dispatch. The operator proof permits review by the owner, not automatic replacement.

To authorize another render for an unfenced writer, first record `operator-legacy-drain` with independent evidence that issued writes are no longer in flight (`drainReference` and `writesDrainedAt`). A stop acknowledgment or empty list is not that evidence. For a verified modern writer whose publication is definitively unusable or whose adoption was revoked, an operator can record `operator-publication-disposition` with the exact image digest, `unusable` or `revoked` disposition, a SHA-256 of the corroborating disposition evidence and the independent write-drain evidence. Do not treat denial, ambiguous storage, or presumed expiry as proof. The original remains intact and any still-adoptable verified result takes precedence. A separate owner action is required for replacement.

Key removal stops selection for new runs immediately. The worker reclaims retired encrypted versions after the last pinned run has settled, including outstanding provider work, liabilities and any still-resumable saved narration. Deployments using the optional OpenAI report fallback receive deterministic reports until the owner supplies a workspace Gemini key for AI narratives.

For a four-core Oracle A1, start with `VIDEO_RUN_WORKER_CONCURRENCY=1`. The Redis worker default is four concurrent jobs. Compare render time and memory on your VM before increasing it.

### Staging and production

- Apply migrations before starting the new API and worker. Keep Redis/BullMQ for the initial beta unless the outbox path has been staged. Before switching queues, pause new work and drain old jobs and provider reconciliation holds; changing the backend does not move in-flight jobs.
- Set `NODE_ENV=production` for the API and worker. In local-storage mode, use an absolute `STORAGE_LOCAL_ROOT` on the same persistent volume in both processes. Database health checks don't verify this mount or prove a worker is consuming jobs. Verify a queue-to-download smoke test and rehearse a restore of PostgreSQL **and** media.
- Set the same `RUN_ARTIFACT_SIGNING_KEY` on every API and worker instance. Use a dedicated random 32-byte key encoded as unpadded base64url and store it in your secret manager. Keep it stable across releases; replacing it invalidates outstanding signed download URLs, which normally last five minutes. Local development can omit it if cross-process links are not needed.
- Use UTC for the API, worker, and PostgreSQL session timezone. Set the HTTPS browser origin for OAuth and request-origin checks, then verify account email and a test alert from staging before inviting users. Keep YouTube in dry-run until live publication has been validated separately.

**Upgrade from environment-based model overrides:** Model IDs no longer come from environment variables. The workspace defaults match the former template. If your deployment overrode model IDs, pause new generation and drain outstanding runs with the original API and workers before this upgrade; old runs without a model snapshot use the shipped defaults. Do not retry already accepted provider jobs under a different model or credential.

## Generation costs and discovery

The media pipeline enforces a 30–45 second target. Example primary-route estimates for 30 and 45 seconds are $3.05 and $4.13 respectively, with base budgets around $3.62 and $4.93 including receipt headroom. Shot count, routing and reshoots change the total. New Briefs start at 45 seconds with a $5 target and $5.50 hard cap. Workspace and Brief daily/monthly limits both apply.

Set `PAID_TEXT_V3_ENABLED=1` on the API and worker to enable journaled paid text dispatch for VideoRun planning and critique. The default is off. With the flag unset or set to `0`, dispatch is refused before contacting the provider and the attempt closes at zero cost.

Scheduled discovery is opt-in. Set `DISCOVERY_ENABLED=true` and configure a positive `DISCOVERY_TEXT_ESTIMATE_USD` in major USD per grounded text request. Discovery can use YouTube search and paid Gemini text independently of a Short, under workspace budgets.

## Google sign-in

Set `GOOGLE_OAUTH_WEB_CLIENT_ID` on the API to enable the Google button and One Tap. Studio reads the public client ID at runtime. Set `AUTH_SIGNUP_ENABLED=false` to limit sign-in to existing accounts. [Google Cloud setup and deployment](docs/GOOGLE_SIGN_IN.md) · [ADR-030](docs/DECISION_LOG.md#adr-030--google-sign-in-alongside-first-party-passwords)

## YouTube publishing

`PUBLISH_DRY_RUN=true` is the default, including when the variable is unset. After preflight, a dry run records completion locally without uploading or assigning a remote video ID. Automatic scheduling still needs a healthy YouTube account connected to the channel.

1. Enable the YouTube Data API v3 for your Google Cloud project and configure a web OAuth client. Register the exact redirect URI configured in `YOUTUBE_OAUTH_CALLBACK_URL`. The local template uses `http://localhost:3001/api/v1/social-accounts/oauth/youtube/callback`.
2. Set `YOUTUBE_OAUTH_CLIENT_ID`, `YOUTUBE_OAUTH_CLIENT_SECRET`, and `WEB_APP_ORIGIN` for the studio return. Supply `SOCIAL_TOKEN_ENCRYPTION_KEY` for stored OAuth tokens and `PUBLISH_SESSION_ENCRYPTION_KEY` for resumable uploads. Each key is 32 bytes encoded as base64url.
3. With those settings loaded, connect the channel in **Settings → YouTube connection** and grant the requested `youtube.upload` and `youtube.readonly` scopes.
4. Keep `PUBLISH_DRY_RUN=true` to rehearse Studio scheduling with an approved Short. If dry-run mode is disabled, the native Short remains exportable but cannot be scheduled through Studio. A connected channel is not proof that live publishing is available. Test the separate legacy live-upload path independently before enabling it.

## Toolchain and checks

- **Studio:** Next.js App Router uses Turbopack for development and production builds.
- **API, worker, and shared packages:** SWC compiles TypeScript to Node.js ESM. TypeScript still checks types and emits package declarations. The build checks that the generated artifacts include working source maps.
- **Quality and tests:** Oxlint checks code and Oxfmt formats it while preserving intentional single blank lines. Vitest runs unit and integration tests. Playwright runs end-to-end tests, with Rspack used only for the standalone browser fixtures.

| Command                    | Purpose                                                               |
| -------------------------- | --------------------------------------------------------------------- |
| `pnpm lint`                | Run Oxlint with warnings treated as failures.                         |
| `pnpm format`              | Apply Oxfmt formatting.                                               |
| `pnpm format:check`        | Check Oxfmt formatting and run toolchain configuration tests.         |
| `pnpm typecheck`           | Run workspace TypeScript checks and generate Prisma Client.           |
| `pnpm test`                | Run Vitest unit and integration tests.                                |
| `pnpm test:e2e`            | Run Playwright end-to-end tests with disposable Docker services.      |
| `pnpm db:validate`         | Validate the Prisma schema.                                           |
| `pnpm db:check-migrations` | Check migration policy against `origin/main` or `MIGRATION_BASE_REF`. |
| `pnpm build`               | Build the workspace and verify the generated artifacts.               |

Use a disposable migrated PostgreSQL database and run `pnpm db:generate` for integration tests. Redis and FFmpeg tests have their own service or executable requirements. Export `DATABASE_URL` for Prisma generation and set an explicit `REELFORGE_API_ORIGIN` for the production build. See the [CI workflow](.github/workflows/ci.yml) and [full-suite reliability workflow](.github/workflows/full-suite-reliability.yml).

## Troubleshooting

| Symptom                                                 | What to check                                                                                                                                                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prisma cannot find `DATABASE_URL` or connect            | Export the environment in this terminal. Check the mapped host port, database name, and credentials. For missing tables, run `pnpm db:migrate:deploy`.                                                                              |
| API or worker cannot find `dist/main.js`                | Run the workspace build from step 4, then restart the process.                                                                                                                                                                      |
| API or worker fails the local media preflight           | Check that the selected Python imports aeneas, that eSpeak and the narration voice are installed, and that `fc-list`, FFprobe and FFmpeg with libass are available. Restart after fixing executable paths or installing voice data. |
| Runs stay queued or the worker cannot connect           | Check that both processes have the same reachable `REDIS_URL` and inspect `http://localhost:3001/api/v1/health` for queue and database status.                                                                                      |
| Studio requests fail or OAuth returns to the wrong host | Match `REELFORGE_API_ORIGIN` to the API listener and `WEB_APP_ORIGIN` to the studio. Verify the exact callback URI registered in Google Cloud.                                                                                      |
| Generation or publishing is blocked                     | Check provider credentials, model IDs, budget headroom, and review state. For publishing, check the connection and preflight gates. A dry-run completion creates no YouTube video.                                                  |

## Contributing

Branch from `main`, open one PR per issue, and keep changes within the assigned work package. Link the issue, record actual check results, and ensure **Required CI** is green on the PR head before integration. Shared contracts, schema and migrations, and root tooling are Core-owned. Leave approval and integration to the authorized reviewers. See [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md), and the [AI editor protocol](docs/AI_EDITOR_PROTOCOL.md).

### Source-of-truth order

Resolve conflicts in this order. New architectural or product decisions require approval from the Core Architect/Reviewer and project owner and a record in the decision log.

1. [Decision log](docs/DECISION_LOG.md)
2. [Project charter](docs/PROJECT_CHARTER.md)
3. [Architecture baseline](docs/ARCHITECTURE_BASELINE.md)
4. [Pipelines](docs/PIPELINES.md)
5. [Module catalog](docs/MODULE_CATALOG.md) and the assigned [work package](work-packages/)
6. [Project state](docs/PROJECT_STATE.md)
7. [Work log](docs/WORK_LOG.md)
