# ReelFurnace serverless rollout

**Status:** An opt-in branch verified offline. This is not a production
deployment or a cost guarantee. Keep `main-fixes` and the original local
runtime usable while reviewing the redesign.

## Product constraints

The full AI production flow stays the same: shot plans, provider and model
routing, full-motion video, quality settings, narration, music, captions,
Critic, human approval and the existing budget rules. There is no still-image
substitution or economy mode. The goal is to stop paying for idle infrastructure,
not to make cheaper-looking Shorts. Provider consumption and any cloud running
cost must be budgeted separately.

```text
Browser -> static Studio -> same-origin HTTPS API
                               |
                     Postgres run state, budget and outbox
                               |
            one-shot relay -> SQS -> existing run engine
                                       |
                       private S3 -> one-off Fargate render
                                       |
                         checked result -> current run only
```

## What is in the branch

- **Static Studio.** An optional static build uses the same screens and session
  checks. Query IDs select details after authorization; no customer data is
  built into the page. Legacy detail links can redirect on the same origin.
  Quiet or background tabs use slower progress probes instead of held SSE
  connections. Late billing can still refresh a quiet run.
- **Private shared storage.** Local files remain the default. AWS S3 and
  S3-compatible storage are supported. AWS versioned S3 can serve a final
  MP4 directly only after the original authorization and signed-link checks,
  with a verified SHA-256, size and object version. The capability expires
  within 60 seconds. Unverified objects use the existing checked body path.
  R2 does not use the versioned-redirect option.
- **Durable queue.** Creation and active transitions record wakes with
  Postgres state. The one-shot relay sends versioned pointers, not prompts
  or credentials. A lease protects relay and consumption; duplicate messages
  cannot replace provider admission, evidence or budget checks. Poll delays
  persist in Postgres. Report partial SQS batch failures without retrying
  successful messages. The scheduled repair export resends an unfinished
  wake with the same ID after one hour, only after the consumer lease ends.
  Automatic repair is capped at two resends per delivery. Keep a DLQ alarm:
  repeated poison jobs require investigation before operator redrive, not a
  new paid run.
- **Render handoff.** Initial assembly pins the original video/audio inputs,
  exact launch configuration and one render attempt. A retry reuses the
  stable ECS token; ambiguous launch replay is bounded to 45 minutes. The
  separate task reads private media and posts a checksum-pinned result.
  The engine adopts it only if the same claim and source media still apply.
  Critic re-edits keep the local path for now.
- **Cancellation.** Accepted ECS IDs are journaled even if they arrive after
  cancellation. A separate cleanup handler finds expired, retired,
  superseded or stopped-run attempts, scopes the stop to their original ECS
  cluster and attempt, and prevents reuse until cleanup confirms retirement.
  The storage-backed renderer also has a 30-minute process deadline after
  it starts. That cap does not apply to Gemini/Grok, video duration, or queue
  time, and is not a substitute for triggering the cleanup handler.
  The reaper defers each picked row for two minutes so a batch of failing
  ECS calls cannot monopolize subsequent scans. The reaper journals a discovered
  task ARN before asking ECS to stop it; an empty active list is not proof of
  shutdown. If automatic reconciliation parks an attempt because task status
  cannot be verified, inspect the pinned task in ECS and stop it there if
  needed, including for canceled or superseded runs. A workspace owner can
  check a still-current run for its verified original staging result before
  authorizing any replacement. This check never launches another render or restores
  canceled or superseded work.
- **Large initial assets.** Optionally use a separate, private S3 scratch
  bucket for a short, size/type-scoped POST form. Completion checks the
  uploader/workspace, content type, declared size, checksum and rights.
  Repeated completion returns one published record. The old JSON and
  version endpoints remain; large replacement-version uploads still need
  a hosted solution.

## Build and pack

- Static Studio:
  `REELFURNACE_STATIC_WEB=1 NEXT_PUBLIC_REELFURNACE_PROGRESS_POLLING=1 pnpm --filter @reelforge/web build`.
  Only upload `apps/web/out`; no Node web server is needed for those files.
  Normal mode keeps its Next.js proxy and legacy routes.
- Native render image:
  `docker build -f infra/Dockerfile.render -t reelfurnace-render .`.
  The BuildKit context allowlist excludes local secrets. This is the default
  Dockerfile target, runs non-root, and executes a real native readiness check
  at build time. Deploy an exact tested image digest to ECS. Register a Linux task definition with `runtimePlatform.cpuArchitecture=ARM64` for a single-architecture A1 image, or `X86_64` for an x86 image. The native task
  needs only scoped object storage, not a database or model/API credentials.
- Full HTTP API image (default for hosted beta):
  `docker build -f infra/Dockerfile.render --target api-http -t reelfurnace-api-http .`.
  Route all `/api/v1/*` to this origin. It keeps full-size asset and replacement
  uploads, legacy media downloads, range requests, and SSE on the existing Nest
  HTTP stack. The HTTP origin and worker use the same database, storage
  configuration and stable secret keys. Run migrations separately.
- Experimental buffered HTTP API image:
  `docker build -f infra/Dockerfile.render --target api-lambda -t reelfurnace-api .`.
  Uses the existing Nest HTTP routes and auth/CSRF logic through the
  [AWS Lambda Web Adapter](https://github.com/aws/aws-lambda-web-adapter).
  It requires application and database readiness. It is not the SQS handler.
  It refuses startup unless `REELFURNACE_BUFFERED_MEDIA_ROUTING=verified`.
  Do not set that for beta. First verify a separate native origin handles every
  asset upload/download, run artifact and SSE path, including historical media.
  Keep auth, cookie/CSRF checks and no-cache behavior identical on both origins.
- Lambda event exports relative to the built API package:
  `dist/modules/runs/wake/run-wake-relay.handler` (nudge events),
  `dist/modules/runs/wake/run-wake-relay.repairHandler` (low-frequency schedule),
  `dist/modules/runs/wake/run-wake-lambda.handler`, and
  `dist/render-task/render-task-reaper.lambda.handler`. Package the queue
  consumer with the native runtime and the correct Lambda runtime interface;
  the CLI and adapter containers are not a substitute for that packaging.
- Keep one existing worker in outbox mode, with no `REDIS_URL`. It still
  runs publishing, discovery, notifications and a five-minute collect-only
  recovery sweep. It does not consume VideoRun messages or re-enqueue active
  runs. The event consumer is not a replacement for this worker. Include
  this process and its database traffic in the beta cost estimate.
- For a no-AWS local start, use the [Compose setup](../../README.md#one-command-local-stack-docker-compose).
  It runs the unchanged Redis worker flow, not an SQS or ECS emulator.

## Hosted configuration gates

1. Use the staging database, migrate once, and keep it separate from desktop
   and production. Select `RUN_QUEUE_BACKEND=outbox` without `REDIS_URL`.
   Set `AWS_REGION` and give `RUN_WAKE_QUEUE_URL` and `RUN_WAKE_NUDGE_QUEUE_URL`
   distinct standard HTTPS SQS queues on every outbox process and on the relay.
   The API refuses to start with incomplete or invalid outbox routing. Configure
   partial failure reporting, bounded function
   concurrency, matching visibility timeouts and DLQ handling. The nudge
   queue wakes the relay after work is recorded and handles delays without a
   constant database probe; deploy a low-frequency repair trigger calling `repairHandler` for lost
   nudges, expired deliveries and jobs sent to the DLQ. Monitor delivery age
   and the DLQ. An unfinished row becomes eligible for repair after one hour;
   do not rely on that as a fast user-facing retry. None of those services are provisioned by the branch.
2. Serve static files privately through the same public domain as the API.
   `infra/static-studio-routing.js` is the CloudFront Functions JavaScript
   2.0 viewer-request handler for the static behavior. Forward
   `/api/v1/*` separately with caching disabled, including session/CSRF
   cookies, query and required headers. Test sign-in, logout, expiry, deep
   links, browsers and isolation. Do not send credential-bearing traffic
   to the static bucket.
3. For hosted rendering use `RENDER_EXECUTOR=fargate`, `STORAGE_DRIVER=s3`,
   `AWS_REGION`, and `RENDER_FARGATE_CONFIG` with the exact cluster ARN,
   revisioned task-definition ARN, container, subnet/security-group IDs and
   explicit public-IP choice. New launches also require the exact immutable
   [render writer declaration](#render-writer-protocol-cutover). Give the
   coordinator the read-only `ecs:DescribeTaskDefinition` permission in addition
   to its existing narrow launch permissions. AWS does not support resource-level
   restriction for this describe action; limit it to the intended region and
   keep `RunTask` restricted to the intended revision. The coordinator only
   requests the pinned revision. Require a
   matching region, narrow IAM and outbound access. Use `RENDER_TASK_REAPER_ENABLED=1` with a bounded
   independently configured trigger and narrowly scoped task stop/list/read
   abilities. Observe real ECS cancellation and recovery before beta.
4. For AWS S3 signed finals enable `STORAGE_S3_SIGNED_DOWNLOADS=1` only with
   actual versioning and checksum reads. Before admitting renders, remove any lifecycle expiry on `render-staging/` for both current and noncurrent versions. On AWS, remove the old `rf-retention=render-staging` rule when merging `infra/s3-media-lifecycle.json` into existing policy, and remove any overlapping workspace-prefix or whole-bucket rule. Removing tags alone does not protect existing objects or keys on endpoints without tagging. Verify the effective lifecycle configuration on every target bucket before opening admissions. If old expiry has already removed a revision, do not treat absence as proof of non-dispatch or a safe disposition. Keep the 14-day draft rule limited to `<workspace-uuid>/runs/draft/` on tagless endpoints; never apply it to render staging.
   For cleanup, review one exact workspace/run/attempt prefix at a time in a bounded operator batch. Require a durably adopted result with verified permanent video, cover and manifest, or a recorded unusable/revoked disposition with verified write drain. Verify the writer can no longer publish, retain the audit, and delete only versions from that exact attempt prefix (including delete markers). Never bulk-expire unresolved or unexplained staging.

   The coordinator's paid clips, narration and music are retained as `<workspace-uuid>/runs/render-input/<run-uuid>/<digest>` before the first assembly or budget hold. Do not expire this namespace, including on tagless endpoints. Before enabling hosted execution, drain admissions and workers and run the [read-only cutover check](../../infra/render-cutover-preflight.sql). Every returned run still pins a paid clip, narration or music receipt as a 14-day `runs/draft/` object; finish or cancel it on the current path first. An existence check is not enough, because the draft can still expire during a later budget hold. Open hosted execution only when the check returns no rows. Missing historical input is not permission to repurchase it.

   Prepared archive objects are now isolated at `<workspace-uuid>/runs/render-output/<run-uuid>/<digest>`. After a terminal disposition, with writers and queue delivery drained, review a bounded inventory for that exact run with the [read-only reclamation query](../../infra/render-output-reclamation.sql), which excludes keys referenced by any step in the workspace. Remove only unreferenced run-scoped output candidates, one exact version at a time. Never apply this procedure to shared `runs/permanent/` digests. Release retained input only after an audited final disposition, verified archive retention where applicable, and proof no render, reconciliation, or edit still consumes those receipts. Retain a record of the exact deleted keys and versions.

   Director collection conditionally creates independent control and result objects. Reader exit cannot replace or block a result already in transit. The recovery role needs `s3:ListBucketVersions` restricted to the collection and control prefixes and `s3:PutObjectTagging` / `s3:PutObjectVersionTagging` for those exact objects. The media lifecycle policy expires only copies tagged `rf-retention=director-applied`, including their noncurrent versions. Pending and quarantined evidence and reader fences stay outside this expiry. Before accepting paid director work on a compatible endpoint, verify conditional create, version listing, tagging and lifecycle behaviour; use local storage or AWS S3 if those capabilities are unavailable.

   Both coordinator and task probe for a missing completion before first launch. Grant `s3:ListBucket` on the private media bucket so a missing HEAD returns 404, plus `s3:GetObject` on the required inputs and staging and `s3:PutObject` on their output paths. On AWS grant `s3:PutObjectTagging` for temporary namespaces. Limit object permissions to the authorized workspace paths. An explicit ListBucket denial or a prefix condition requiring a ListObjects request parameter can still return 403 on HEAD. Use an isolated bucket if its object names cannot be disclosed to the role. Signing also needs `s3:GetObjectVersion`; grant applicable KMS permissions when using SSE-KMS. In staging check a nonexistent allowed completion yields 404, a present authorized completion verifies, and a forbidden object yields denial with each intended role. Route old or incompatible
   objects through the full HTTP origin, not the buffered Lambda API. For initial uploads,
   `STORAGE_S3_UPLOAD_BUCKET` must point to a separate private scratch bucket
   with exact-origin CORS and object expiration. Send metadata to
   `POST /api/v1/workspaces/:workspaceId/assets/direct-uploads`, POST the
   file/form directly to S3, then call `POST .../direct-uploads/:id/complete`.
   Test browser seeking, long downloads and real large uploads on staging.
5. Set staging budget alerts, per-provider caps, log retention, private
   network/file policies, DB connection limits, media cleanup and rollback.
   Keep publishing in dry-run and discovery off during staging.
   Never expose the test stack as production or enable paid providers
   without explicit approval. There is no automatic data migration from
   the desktop local storage; verify copies/restores before any cutover.

## Render writer protocol cutover

Pause new render admissions. Keep old consumers, the reaper and their storage
access available long enough to drain work already accepted. Inventory and
reconcile the **actual** ECS tasks, not just queue messages. Verify exact task
shutdown and adoption/settlement of original output; also account for
outstanding writes after a stop. An old writer may finish a write after ECS
reports shutdown. An empty prefix, negative listing, elapsed time or v1
publication marker does not prove a legacy writer is fenced. Retain unknown
legacy attempts and their evidence for scoped reconciliation instead of
starting a successor or labelling them as having the new protocol.

Apply the migrations in [the rollout checklist](../../README.md#pr-182-migration-and-credential-rollout).
Build and verify the `render` target, publish it by immutable digest, and run
`node apps/api/dist/render-task/main.js --check-render-writer` **from that
exact image** in the trusted release pipeline. The new image prints
`handoff-v2`; a legacy image does not support this command. Run the native
preflight as well. Use that build's tested digest when making the deployment
declaration, not a mutable tag, the old deployed image, or a Boolean opt-in.
Register a new Fargate task-definition revision with the tested repository
and digest in its renderer container `image`. Use no custom entrypoint, no
container restart policy and no metadata-endpoint override. Fargate Linux
platform 1.4.0 (pinned by the new invocation) supplies the local metadata endpoints. Set the
`writer` field in the trusted `RENDER_FARGATE_CONFIG` release configuration:

```json
{
  "protocol": "handoff-v2",
  "taskDefinition": "arn:aws:ecs:ap-south-1:123456789012:task-definition/reelfurnace-render:7",
  "container": "render",
  "image": "123456789012.dkr.ecr.ap-south-1.amazonaws.com/reelfurnace-render@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

The coordinator describes the exact active task-definition revision and rejects
an absent or mismatched declaration, a mutable image, a custom entrypoint, or
an enabled restart policy before new admission. The new standalone command
validates its fence and its running container's local metadata before it reads
staging or renders. An existing admission keeps its original request and
client token; recovery of that attempt must not depend on current launch
configuration. Verify this compatibility with the current coordinator, task
image, IAM and private storage in staging before reopening admissions. To roll
back, pause and drain the new writer and its outstanding writes first; do not
pair an old image with the new declaration or discard live fencing evidence.

## Queue cutover for an existing installation

The outbox migrations are additive. They do not copy delayed jobs from Redis
or synthesize wakes for runs already in flight. Keep Redis and its original
workers up while pausing new generation and schedules. Drain active runs,
pending provider submissions, and reconciliation holds before changing queue
backends. If any cannot be drained, do not switch that installation yet.
Never regenerate the work to manufacture an outbox entry.

Apply migrations before starting outbox processes. Verify a new offline test
run stores a wake in PostgreSQL and advances through the consumer before
reopening admission. For rollback, stop admitting new work and drain the
outbox and any accepted render/provider jobs first. A Redis worker cannot
consume an SQS wake, and swapping the backend flag does not move jobs.

## Verification boundary

The offline suite covers the unchanged full-motion provider interfaces
with fake responses, actual disposable Postgres, duplicated messages,
lost fake ECS acknowledgment, real FFmpeg encoding to a 30-second
1080×1920 Short, one video submission per shot, one narration and music
submission, and the existing final human approval gate. The offline
FFmpeg suite uses fixture alignment. Local static-browser smoke used the
same-origin handler and fake authorized and anonymous sessions.

Still required: run Compose and build the deployment images under Docker, run real aeneas/eSpeak
preflight and smoke, stage IAM/CloudFront/S3/SQS/ECS behavior, exercise
interruption and restore with disposable data, and verify cloud cost and
cancellation timing. Keep the live paid generation test separate and obtain
approval for a single capped test. No code in this branch claims a staging
deployment, production readiness, or a zero AWS bill.
