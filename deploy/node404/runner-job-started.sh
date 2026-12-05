#!/usr/bin/env bash
# Job-started hook for the node404 self-hosted runner (ACTIONS_RUNNER_HOOK_JOB_STARTED).
# The repository is public, so a fork pull request could ask for this runner by label.
# This hook runs before any job step and fails every job that is not the main-branch
# deploy workflow started by workflow_run or workflow_dispatch.
set -euo pipefail
want_repo="imTusharsingh/reelforge"
want_workflow="imTusharsingh/reelforge/.github/workflows/deploy.yml@refs/heads/main"
case "${GITHUB_EVENT_NAME:-}" in
  workflow_run | workflow_dispatch) ;;
  *)
    echo "node404 runner: event '${GITHUB_EVENT_NAME:-unset}' is not allowed" >&2
    exit 1
    ;;
esac
if [ "${GITHUB_REPOSITORY:-}" != "$want_repo" ] ||
  [ "${GITHUB_REF:-}" != "refs/heads/main" ] ||
  [ "${GITHUB_WORKFLOW_REF:-}" != "$want_workflow" ]; then
  echo "node404 runner: only $want_workflow may run here" >&2
  exit 1
fi
echo "node404 runner: job allowed (${GITHUB_EVENT_NAME} on ${GITHUB_REF})"
