# Deploying to node404

node404 is the Oracle Cloud arm64 VM behind https://130-210-25-53.sslip.io. The site is public (no Caddy basic auth since 6 Dec 2026); Caddy only terminates TLS and proxies to web. The Caddyfile lives on the VM at `/opt/reelforge-deploy/Caddyfile`, not in this repo. The full server runbook (bastion, Oracle console, troubleshooting) lives outside the repo.

## How it deploys

1. A pull request merges into `main`. CI runs on the push.
2. When CI passes, `.github/workflows/deploy.yml` starts (`workflow_run`). It never runs for pull requests.
3. **Build** (GitHub-hosted `ubuntu-24.04-arm`): builds `deploy/node404/Dockerfile` for `linux/arm64` and pushes `ghcr.io/imtusharsingh/reelforge-app:<sha>` and `:main`. One image serves api, worker, web and migrate. Layers are cached in GitHub Actions cache. If the image for that SHA already exists, the build is skipped.
4. **Deploy** (self-hosted runner `node404`, environment `production`, one deploy at a time): runs `deploy/node404/deploy.sh <sha>` on the VM:
   - `scripts/check-prod-env.sh` checks that every required key in `.env.production.example` is set and non-empty in the VM env file, and that `PUBLISH_DRY_RUN=true`. It prints key names only.
   - Copies the env file to `backups/env/` (dated, newest 30 kept).
   - Pulls the image, then `pg_dump`s the database to `backups/db/` (dated, newest 7 kept).
   - Runs migrations once: `docker compose run --rm migrate`.
   - `docker compose up -d --wait` with the new image, then smoke checks: api `/api/v1/health`, web `/` (2xx/3xx), the web proxy to the API, and Caddy over HTTPS on the VM (`/` 2xx/3xx and `/api/v1/health` 200; the site is public, no login).
   - On any failure after the pull it restores the previous release (image and compose file) and the job fails.
5. The deployed SHA is recorded in `/opt/reelforge-deploy/state/current-sha` (previous one in `previous-sha`).

Nothing is built on the VM. The VM compose file is `deploy/node404/compose.yml`; each deploy copies it to `/opt/reelforge-deploy/compose.yml` and keeps a copy per release in `releases/`.

## Roll back or redeploy

GitHub → Actions → **Deploy node404** → **Run workflow** on `main`, and enter the full SHA of an earlier `main` commit (empty means current `main`). The image already exists in GHCR, so only the deploy runs.

Migrations only go forward. Rolling back the code does not undo a migration. Each deploy's database dump is in `/opt/reelforge-deploy/backups/db/`; restoring one is a manual decision (`pg_restore`), never automatic.

## Where env lives

- The only real env file is `/opt/reelforge-deploy/.env` on the VM (owner `ubuntu`, group `ghrunner`, mode 640). It never goes into git, the workflow, or logs.
- `.env.production.example` lists every key with placeholders. Keys in its REQUIRED block must be set or the deploy stops before migrations.
- To change a value: edit the file on the VM, then rerun the latest deploy from Actions (or `docker compose up -d --force-recreate api worker web` in `/opt/reelforge-deploy`).
- `PUBLISH_DRY_RUN` must stay `true`; the deploy refuses to run otherwise.

## Runner security

The repository is public, so the `node404` runner refuses any job except `deploy.yml` on `main` started by `workflow_run` or `workflow_dispatch` (job-started hook `deploy/node404/runner-job-started.sh`, installed at `/etc/ghrunner/job-started.sh`). The runner only makes outbound connections; no inbound port is open on the VM. Fork pull requests need maintainer approval before any workflow runs.
