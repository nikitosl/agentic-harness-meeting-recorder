#!/usr/bin/env bash
# Checks the agents' git-guard hook runs before every `git push`.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ -f package-lock.json && ! -d node_modules ]]; then npm ci --silent; fi
npm test --silent
# The Swift helper must at least compile.
if command -v swiftc >/dev/null; then bash scripts/build-helper.sh; fi
