#!/usr/bin/env bash
# Checks the agents' git-guard hook runs before every `git push`.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
[[ -d node_modules ]] || npm ci --silent
node --test
