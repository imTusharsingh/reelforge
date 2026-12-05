#!/usr/bin/env bash
# One-time: register the node404 GitHub Actions runner and start it as a systemd service.
# Run on node404 as a sudo-capable user. Reads the registration token from stdin so it never
# lands in shell history or the process list:
#   sudo deploy/node404/register-runner.sh < token.txt     (then delete token.txt)
# Get the token from GitHub: Settings -> Actions -> Runners -> New self-hosted runner (valid 1 hour).
# Prerequisites (already done on node404): user ghrunner in the docker group, runner unpacked in
# /home/ghrunner/actions-runner, job-started hook at /etc/ghrunner/job-started.sh.
set -euo pipefail
R=/home/ghrunner/actions-runner
IFS= read -r TOKEN
[ -n "$TOKEN" ] || { echo "no token on stdin" >&2; exit 1; }
cd "$R"
sudo -u ghrunner ./config.sh --unattended --replace \
  --url https://github.com/imTusharsingh/reelforge \
  --name node404 --labels node404 --work _work --token "$TOKEN"
unset TOKEN
./svc.sh install ghrunner
./svc.sh start
./svc.sh status | head -5
