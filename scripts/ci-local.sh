#!/usr/bin/env bash
# Run the exact steps .github/workflows/ci.yml runs, locally.
#
# Why this exists: a green local suite is NOT the same claim CI makes. CI also
# builds dist/, proves the entrypoints the Dockerfile and systemd unit name
# actually exist and load, builds and RUNS the single-file bundle, and checks
# package.json/package-lock.json agree. Each of those has caught a real defect
# that typecheck+test stayed green through.
#
# Use this before opening a PR so a red CI is never the first time anyone learns
# a change is broken.
set -euo pipefail

step() { printf '\n=== %s ===\n' "$1"; }

cd "$(dirname "$0")/.."

step "typecheck"
npm run typecheck

step "test"
npm test

step "build"
npm run build

step "dist/ entrypoints resolve"
node scripts/verify-dist.mjs

step "bundle (builds AND executes it)"
npm run bundle

step "package.json and package-lock.json agree"
node scripts/check-version-sync.mjs

# The prose. CI runs this too (cross-links job); it belongs here so `npm run
# verify` and CI cannot disagree about whether the docs are true.
step "docs match the repository"
npm run --silent docs:claims

printf '\nALL CI STEPS PASSED\n'
