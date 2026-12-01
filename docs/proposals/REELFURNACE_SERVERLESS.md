# ReelFurnace: usage-based beta architecture

**Status:** Working proposal and implementation on the isolated `reelfurnace-serverless`
branch based on `main-fixes`. This document describes a target, not a deployment.

## Design

```text
Creator -> static homepage and Studio -> HTTPS API (API Gateway / Lambda)
                                                |
                                Postgres: runs, ledger, step claims, outbox
                                                |
                              SQS / one-off scheduled wakeups
                                   /                         \
                   short provider steps               container render job
                submit -> save ID -> exit                  FFmpeg
                      -> poll later                read/write private objects
                                   \                         /
                               private S3-compatible media store
```

- Keep the current TypeScript domain and Prisma schema. Initial target is Neon
  Postgres behind the API and short handlers. Keep database connection budgets
  and concurrency low. Use the existing tenant authorization rules; test
  cookies and CSRF on the real same-origin UI/API entry point.
- Queue messages are wakeups, never authority to resubmit. Write an outbox
  record with the Postgres state transition; use a retryable dispatcher and a
  bounded repair path. Claim by run, step and generation with a durable lease.
  At-least-once delivery and lease expiry must not duplicate a paid dispatch.
  Preserve provider evidence, original reservations, receipts and pause reasons;
  ambiguous paid attempts go to reconciliation, not a fresh POST.
- Persist provider job IDs and the next due time so idle waits incur no container
  time. Recheck from a delayed message or a one-time scheduled wake; stale
  messages are safe no-ops. Studio progress can use a small incremental status
  endpoint with cursor, adaptive backoff and a stop on terminal status, rather
  than holding a function invocation open.
- Use a one-off Fargate task to run the existing renderer on an immutable
  render manifest. It receives no AI API keys. Read inputs from private storage,
  use ephemeral disk, upload a checksummed result, and publish it only against
  the still-current attempt. A crash before or after upload must be recoverable
  without duplicating the final artifact or spending again.
- R2 or S3 stores bytes; Postgres stores ownership and integrity metadata.
  For serverless cutover, add scoped, expiring direct media transfer after
  authorization. Do not proxy large videos through Lambda or make the bucket
  public. Retain final media; expire only intermediates not needed by an
  active/recoverable run. Copy existing objects and verify their hashes before
  switching any live storage driver; this branch does not migrate existing data.
- Keep YouTube, scheduled discovery and automatic paid retries disabled for the
  first serverless beta until each is verified with its own recovery tests.
  Keep a local test path and never use paid credentials in CI.

## Rollout checklist

1. Private shared storage behind the existing storage port. Validate local and
   S3 protocol paths, tenant isolation, failure classification and byte ranges.
   Real R2 smoke and integrity-checked content cutover are separate gates.
2. Standalone render entry point and artifact handoff, then an isolated
   offline worker crash test. Compare the hosted runner against the same
   full-motion inputs and timing as the current worker. Do not make a paid
   benchmark an automatic test.
3. Short-lived API, static Studio and queue/schedule adapters. Gate cutover on
   one complete no-provider run, recovery after worker termination before and
   after submit and upload, replay, cancellation, proxy/auth and mobile playback.
4. Align remaining developer-facing branding only with compatibility covered.
   Public ReelFurnace naming is already inherited from the base. Preserve existing
   workspace/media keys, cookie compatibility, database data and Git remote;
   migrations for queue names or environment variables must be staged. Do not
   rename the remote repository as part of this branch.
5. Require explicit approval before provisioning cloud resources or enabling
   real paid video. Set storage quotas, retention, log limits and concurrency,
   and test backup/restore. No idle NAT, load balancer or worker service for beta.

The goal is **near-zero idle infrastructure**, not a guaranteed zero AWS bill.
Do not change the product's AI generation flow to reduce costs: keep the
existing full-motion video production, shot plan and provider/model routing,
quality targets, narration, music, captions, Critic, and approval behavior.
The native renderer assembles the same provider-produced clips in a different
execution environment; there is no still-image substitution or cheaper video mode.
Meter per-run provider usage separately from compute, storage and transfer.

## Standalone renderer

The API package build now emits a standalone native-media entry point. To run
it on already-saved inputs:

```sh
pnpm --filter @reelforge/api start:render /absolute/path/to/render-manifest.json
```

Pass a trusted manifest with numeric `schemaVersion: 1`, UUID `workspaceId`,
`runId` and `attemptId`, pinned clip receipts with seconds and transition,
pinned `narration` and `music` receipts, `transcript`, `language`, and `pace`.
Each receipt has only `objectKey` and `checksumSha256`. It does not connect to the
API, DB, queue, or generation providers. It does need the same asset storage,
FFmpeg/ffprobe, aeneas, eSpeak, and fonts as the existing renderer. Its stdout
receipt identifies a private, content-addressed record of the staged video and
cover; it does not finish a run. Only a future API settlement transaction may
verify/adopt the output while the same attempt still owns the run.

The opt-in FFmpeg smoke test uses local synthetic assets and fixture alignment,
so it exercises actual encoding and storage without network or AI spend:
`RUN_STANDALONE_RENDER_SMOKE=1 pnpm test apps/api/src/render-task`.

Staging receipts carry a checksum of the validated render input as well as the
workspace/run/attempt identifiers. The result reader verifies all four against
the expected task and checks every object's key, size and digest. The production
orchestrator must still persist the claim, call the reader and recheck the claim
under the run lock when adopting the artifacts; reading is not settlement.

A standalone assembly claim can now be pinned on the existing ASSEMBLING step
under the run lock. New inputs can replace the claim only from the current run
snapshot. The completion adapter consumes the exact claim atomically with the
assembly archive write; stale, duplicate and paused completions cannot publish.
The hosted dispatcher is not yet connected to this transaction. CRITIC
re-edits still use the existing local renderer until their rewind/fencing and
recovery are tested separately.

Set `LOCAL_STAGED_RENDER=1` in an offline/local assembly test to exercise the
complete staging bridge from the application. The existing worker still runs
the render in-process in this mode. It reuses the saved provider media, pins an
assembly claim, stages/validates the output, and archives it using the existing
billing snapshot. Changed source media or a paused stage cannot publish. The
flag is off by default and does not start an ECS task or replace the queue.

## Durable wake transport

A run wake can be recorded in the same Postgres transaction as the state change
that needs it. The wake ID is stable within a run and a logical dispatch key;
reusing a key with different job parameters fails. The database enforces the
workspace/run pair. A one-shot relay leases a bounded batch with
`FOR UPDATE SKIP LOCKED`, sends only versioned workspace/wake identifiers to a
standard SQS queue, and acknowledges only its current lease. Failed deliveries
back off; a crash before recording SQS acceptance can redeliver the same ID.
The message is a wakeup, not authority to create an AI job.

The relay can be packaged as `pnpm --filter @reelforge/api start:wake-relay`.
It uses the database connection, an IAM role with permission to send to exactly
one queue, `AWS_REGION` and `RUN_WAKE_QUEUE_URL`; it never starts Nest,
Redis or a renderer. This branch does not run the relay by default or provision
the queue. Consumer settlement, durable continuation, and worker/API cutover
must be wired and tested before enabling the hosted mode.

A separate consumer lease now fences processing and settlement, independently
of the relay lease. Successful wakes are terminal; a requested delay makes the same
wake available again, and a late worker cannot clear its successor's retry.
The SQS batch adapter reports failed records individually. Keep the processing
lease longer than the function's hard timeout, configure queue visibility and
redrive for crash recovery, and preserve the run engine's provider locks and
evidence checks. The worker entry point and live producer routing are not yet
enabled.

The experimental application queue can use `RUN_QUEUE_BACKEND=outbox` with
`REDIS_URL` absent. Run creation and active transitions now write the next wake
in the same transaction; fan-out persists shot wakes, and a settled child
schedules a parent check in the same transaction as its wake completion. The
existing Redis mode is unchanged and the two modes cannot run together.

The SQS function export is `dist/modules/runs/wake/run-wake-lambda.handler`
relative to the API package. It boots the existing engine and requires native
media readiness before any paid work. Real AWS packaging, function timeout,
visibility time, scheduled relay, monitoring, and an independent render-task
dispatcher remain deployment gates. Do not enable this mode on production
data or with live paid providers until those gates and end-to-end tests pass.

The native command also accepts `--stored <workspaceId> <runId> <attemptId>
<inputChecksumSha256>`. This mode reads a bounded, checksum-pinned manifest
from private storage. A replacement native worker needs no database, queue,
model keys, or transcript in command-line arguments. Completion is recorded as
a small attempt-scoped storage marker after the media and verified receipt
exist. A restart can collect that receipt without encoding again. The ECS
launch/poll transport and its dispatch timeout are still separate work.

The Fargate transport builds a one-task `RunTask` request with a pinned task
definition revision, fixed command and the render attempt UUID as the
idempotency token. It limits replay of ambiguous submission to 45 minutes,
below ECS's minimum one-hour post-stop deduplication interval. A caller must
store the exact configuration and admission time transactionally before calling
the transport; an unknown task is not permission to launch a replacement.

Initial assembly supports experimental `RENDER_EXECUTOR=fargate` only with
`RUN_QUEUE_BACKEND=outbox`, `STORAGE_DRIVER=s3`, `AWS_REGION`, and a validated
`RENDER_FARGATE_CONFIG` object containing cluster ARN, task-definition ARN with
revision, container name, subnet IDs, security-group IDs, and an explicit
public-IP boolean. The stage pins the region/configuration and admission time
before dispatch. Recovery reuses that plan, records the task ARN once known,
and returns a delayed durable wake instead of waiting in-process. It adopts a
completion only after rechecking the current claim and all saved media. Native
task image, roles, outbound networking, task stop/reaping, and real AWS smoke
validation are still required before enabling the mode for users.

Build the dedicated Fargate renderer with
`docker build -f infra/Dockerfile.render -t reelfurnace-render .`. Its
allowlisted build context excludes environment files, local fixtures, and
credentials. At runtime it uses a non-root user and receives only a scoped
object-store identity; do not give this image a DB URL or provider keys.
The ECS task definition should use its exact image digest after the build and
native alignment smoke pass. The render image is not the Lambda consumer
runtime image.

The one-shot relay can also run as the Lambda export
`dist/modules/runs/wake/run-wake-relay.handler`. It exits after one bounded
batch and does not need the native renderer image. A deployment must supply
a short bounded trigger for due work plus a missed-wake repair path; none is
provisioned here and the handler has no internal polling loop.

Set `NEXT_PUBLIC_REELFURNACE_PROGRESS_POLLING=1` on the web build to use
short, authenticated progress probes instead of SSE. The probe returns only
the current revision and whether updates are expected to be quiet. Stable,
paused and background-tab views slow down, and the browser refreshes the full
run detail only when the revision increases. Quiet runs still surface late
billing updates. Redis/SSE mode remains the default.

With a **separate standard SQS nudge queue** configured as
`RUN_WAKE_NUDGE_QUEUE_URL`, a committed enqueue or finished consumer batch
signals the relay once. After a batch the relay schedules another delayed
nudge only when the database contains due or future work. This avoids a
constant one-minute probe of a sleeping database. A separately configured
low-frequency repair trigger is still needed to recover a lost nudge. Queue
leases tolerate duplicate nudges; neither queue nor trigger is provisioned
by this branch.

For an AWS **versioned** S3 media bucket, `STORAGE_S3_SIGNED_DOWNLOADS=1`
lets the browser fetch a finished MP4 directly. The same session, workspace
and ReelFurnace signed-link checks run first. The service verifies the S3
version, full SHA-256 and byte size and issues a private redirect to that
version for at most 60 seconds. An unversioned, unmatched or legacy object
uses the existing verified streaming path instead. R2 and other custom
endpoints do not use this opt-in. Large uploads, older files, and real mobile
playback for this mode still need verification before serverless cutover.

## Static Studio export

Build with
`REELFURNACE_STATIC_WEB=1 NEXT_PUBLIC_REELFURNACE_PROGRESS_POLLING=1 pnpm --filter @reelforge/web build`.
The result is `apps/web/out` with no Next.js server or runtime API origin.
Studio details use query IDs and fetch from the same-origin API after sign-in;
the build contains no app or account data. The normal Next.js build keeps its
legacy routes and proxy. Attach `infra/static-studio-routing.js` to the
CloudFront Functions JavaScript 2.0 viewer-request hook for the static behavior
to preserve legacy deep links and map extensionless HTML paths. Leave Next
assets and route data files intact. Route `/api/v1/*` to a separate API origin
under the **same** public domain, with caching disabled and with session/CSRF
cookies, relevant headers and query intact. This defines the boundary but does
not provision either origin or establish a live API deployment.

The existing Nest HTTP API has a prepared Lambda Web Adapter image target:
`docker build -f infra/Dockerfile.render --target api-lambda -t reelfurnace-api .`.
It keeps the same routes and CSRF/session middleware, and exposes readiness
only when the application and database are ready. See the
[AWS Lambda Web Adapter](https://github.com/aws/aws-lambda-web-adapter).
Do not put the buffered API image into beta before testing the upload/old-video
limits and the CloudFront same-origin forwarding contract. The render image
remains the default build target and has no HTTP adapter.

The offline rehearsal uses the unchanged full AI provider contracts with fake
network responses to drive a new L2 run across the durable queue from
Planning to human approval. It redelivers each wake, loses the first fake
Fargate acknowledgment, then renders the six real test clips with FFmpeg in
the separate native entry path. The assertion checks the duplicate-free audio
and shot submissions, valid 30-second 1080×1920 MP4, and bounded accounting
manifest. It does not validate native aeneas alignment or real AWS.

The storage-backed native task has a hard 30-minute process deadline, so a
hung local encoder or storage call cannot keep that container running forever.
This is a last-resort cap, not cancellation. Deployment still needs an
account-level reaper for orphaned tasks and an immediate stop path for runs
cancelled after a task is launched.

### Direct large asset uploads

A separate private AWS `STORAGE_S3_UPLOAD_BUCKET` enables the two-step asset
upload endpoint. An editor first sends metadata (including file size,
SHA-256 and rights) to `POST /api/v1/workspaces/:workspaceId/assets/direct-uploads`.
The response gives a five-minute S3 POST form constrained to one staging key,
exact file size and media type. After the browser posts the file, call
`POST /api/v1/workspaces/:workspaceId/assets/direct-uploads/:id/complete`.
Completion is scoped to the same uploader, verifies the staged size,
checksum and original format rules, and publishes one asset. Repeating
completion returns the same published record. The original JSON upload
and version endpoints are unchanged.

Configure the temporary bucket with public access blocked, a restricted
browser CORS origin, and an expiry lifecycle for all staging objects.
Keep its permissions separate from final media. Run a live cross-origin
smoke (including a 4.5 MB fixture and retries) before the buffered API
cutover. Large **replacement versions** do not use this new endpoint yet.
