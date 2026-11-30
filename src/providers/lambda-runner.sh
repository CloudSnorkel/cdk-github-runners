#!/bin/bash

set -euo pipefail

# extract parameters
RUNNER_JIT_CONFIG=$(echo "$1" | jq -r '.jitConfig // empty') # state machines from before it was encrypted, while deployment updates them
RUNNER_ENCRYPTED_JIT_CONFIG=$(echo "$1" | jq -r '.encryptedJitConfig // empty')
RUNNER_NAME=$(echo "$1" | jq -r .runnerName)
RUNNER_LABEL=$(echo "$1" | jq -r .label)
OWNER=$(echo "$1" | jq -r .owner)
REPO=$(echo "$1" | jq -r .repo)
GITHUB_DOMAIN=$(echo "$1" | jq -r .githubDomain)

# check for stolen runners
./job-reporter.sh "${RUNNER_NAME}"

# start runner
RUNNER_JIT_CONFIG=${RUNNER_JIT_CONFIG:-$(for c in $RUNNER_ENCRYPTED_JIT_CONFIG; do aws kms decrypt --query Plaintext --output text --ciphertext-blob "$c"; done | tr -d '\n')}
./run.sh --jitconfig "${RUNNER_JIT_CONFIG}"
echo Run done

# print status for metrics
STATUS=$(grep -Phors "finish job request for job [0-9a-f\-]+ with result: \K.*" _diag/ | tail -n1)
if [ -n "$STATUS" ]; then
  echo CDKGHA JOB DONE "$RUNNER_LABEL" "$STATUS"
fi
