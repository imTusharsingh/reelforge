# ReelFurnace Pipeline v2

**Status:** Proposed. This is not a production cutover or approval to spend.

## Decision

Keep full AI video generation, current workspaces and approvals. Replace the
generation sequencing and recovery contract, not every adapter at once. Use
Postgres as the source of truth for runs and paid operations. Redis wakes work;
the queue is not proof that an operation ran or never ran.

The live failures expose three different problems: uncertain synchronous text
requests, a worker MP4 readiness check that failed after paid planning, and a
local 45-second plan that rejected saved narration ending at 38.9 seconds. The
last run recorded $0.74, zero held and zero video clips completed. The local
build was not the latest main: main already supports some narration-fit cases.
Do not attribute the local result to current main or discard its existing fit
and settlement safeguards.

## Flow and checkpoints

1. **Admit.** Pin the pipeline version, workspace, creative brief, locale, voice
   and pace, provider/model choices, key version references, duration range,
   and approved spend. Probe applicable local tools and storage using synthetic
   inputs; verify the cheapest feasible configuration before spending. No
   provider check silently substitutes a model or sends a paid request.
2. **Script.** Save a content-validated script and transcript digest. Use
   caption readability and estimated word timing as drafting targets, not the
   final clock. A targeted repair is a distinct paid attempt and must pass
   admission. Narration or shot work must not inherit an unaccepted script.
3. **Narrate and measure.** Save the original audio and settlement receipt;
   use local alignment to measure words and phrases and validate coverage.
   Timing derives from the audio at the pinned pace. Choose a delivery length
   inside the user's approved range (for example 41 seconds for 38.9 seconds
   of speech, including a short outro). Exact-duration mode is an explicit
   preference, not an undocumented constraint for every format.
4. **Compile and quote.** Save an immutable, frame-accurate edit plan with
   beat coverage, ordered shot windows and caption cues. Choose cuts between
   spoken beats. Distinguish rendered frames from provider-billed seconds and
   round each request to a supported provider duration. Fit or split a beat
   before buying video; never freeze a clip to hide an impossible plan. Price
   pending clips, remaining audio/critique, and any funded fallback separately.
5. **Generate and collect.** Buy full-motion AI clips with bounded concurrency.
   Admit and record each provider operation separately. Completed artifacts and
   charge evidence survive worker restarts; retrying shot four cannot
   regenerate shots one through three. Keyframes and optional music have
   their own records; neither can invalidate successful work independently.
6. **Assemble, verify, review.** Render offline from exact artifact digests
   and a render-manifest version. Probe output duration, stream layout,
   captions, and tail sync. Render retry does not buy video again.
   The Critic has its own budget and recoverable step. Human approval and a
   separate publishing/reconciliation flow remain required for beta.

Each checkpoint carries an input digest, output references with checksums,
actor and timing, and a version. Record paid dispatch intent, reservation,
attempt, observed vendor result and settlement separately. State transitions
and wake intent persist together. Reuse only identical compatible inputs;
invalidate only descendants of an explicitly edited checkpoint. Already
recorded spend remains attached to the run even if an output is superseded.

## Spend and recovery

- Display the **estimate range**, **approved maximum**, and separately the
  **recorded** and **unresolved** spend. The cap governs ReelFurnace's
  authorization; it cannot promise that a vendor invoice never differs.
- Under the relevant lock, admit only if recorded spend plus unresolved
  reservations and this operation's conservative upper bound fit both the run
  cap and effective workspace/channel limits. Keep no unfunded auto-repair.
  Never dispatch an unpriced operation. If a later bill exceeds its reservation,
  record it honestly, stop additional spend, and surface a reconciliation task.
- **Local failure:** bounded retry with backoff, then offer Retry stage.
  **Proven not submitted:** release or reuse the reservation exactly once;
  retry that operation within policy. **Provider accepted:** poll or collect;
  do not submit again. **Unknown:** preserve the hold and expose Check provider
  status. A replacement requires proof the original did not run, or an explicit
  owner decision where supported; never represent it as a free retry.
- **Invalid definitive output:** preserve the receipt and charge; allow a
  targeted repair with an incremental quote, or reuse compatible artifacts.
  On rate limits, honor retry-after under a shared provider limiter. Don't
  rotate keys mid-flight; unresolved attempts continue to use their pinned
  identity where possible. Restart with a new key only for an explicitly
  authorized, safe new attempt.
- **Budget pause:** show a shorter eligible cut, explicit owner-approved cap
  increase, or stop. Don't use a budget label for a local media failure.
  UI shows the exact stage, what's saved and what the next click may cost.

## Release sequence

1. **Cut planner first:** deterministic frame windows and regression tests for
   the 38.9-second duration, tight provider clip lengths, missing coverage and
   no feasible cut. Do not change the actual account cap or provider routing.
2. **Durable draft and quote:** persist narration-first checkpoints, validate
   the final manifest, and move video admission behind the quote. Exercise a
   real database with fake provider transports before any paid run.
3. **Recovery UI and fault injection:** restart before dispatch, after possible
   acceptance and before settlement; replay duplicate jobs; inject media
   preflight failure, expired artifacts, stale consent, and cost overage.
   Verify no duplicate submissions, no silent charges, and no discarding good
   outputs. Test short, long, and multilingual narration and both exact and
   flexible timing for supported formats.
4. **Opt-in canary:** new runs pin v2; existing runs stay on their original
   pipeline. Preserve data and rollback only admission of new v2 runs, not
   in-flight vendor operations. Require independent review, green CI, one
   explicitly capped real run with a playable MP4, and successful manual
   recovery before widening. Keep dry-run publishing for the generation smoke.

Not in the first rollout: long-form support, provider replacement, migration of
partially spent runs, or removing the hard cap. Confirm vendor duration and
pricing contracts for configured models before enabling a route.
