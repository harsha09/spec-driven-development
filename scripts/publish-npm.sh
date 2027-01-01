#!/usr/bin/env bash
# Publish @structured-vibe-coding/core then @structured-vibe-coding/cli from package dirs.
# A successful publish continues even if npm view still lags; that lag is a warning.
set -euo pipefail

TAG="${1:-latest}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ -z "${NODE_AUTH_TOKEN:-}${NPM_TOKEN:-}" ]; then
  echo "::error::NODE_AUTH_TOKEN or NPM_TOKEN must be set for publish"
  exit 1
fi

# Prefer NODE_AUTH_TOKEN for npm
export NODE_AUTH_TOKEN="${NODE_AUTH_TOKEN:-$NPM_TOKEN}"

node scripts/ensure-unpublished-version.mjs
VERSION="$(node -e "process.stdout.write(require('./packages/core/package.json').version)")"
echo "========================================"
echo "Publishing version ${VERSION} (tag=${TAG})"
echo "========================================"

# Quick auth diagnostic (helps when publish fails with 404/403)
echo "npm whoami (auth check):"
npm whoami 2>&1 || echo "(npm whoami failed — token may be invalid or lack scope access)"

# Ensure .npmrc exists for this shell (CI also writes one)
if [ ! -f .npmrc ]; then
  echo "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}" > .npmrc
fi
# Package dirs need auth too when publishing from subdirectory
cp .npmrc packages/core/.npmrc
cp .npmrc packages/cli/.npmrc

registry_has() {
  local name="$1"
  npm view "${name}@${VERSION}" version 2>/dev/null | grep -q "${VERSION}"
}

# npm can accept a publish and still hide it from npm view for several minutes.
# Wait up to ~15 minutes with exponential backoff (5s, 10s, 20s, … capped at 60s).
REGISTRY_WAIT_SECONDS="${REGISTRY_WAIT_SECONDS:-900}"

wait_for_registry() {
  local name="$1"
  local delay=5
  local elapsed=0
  local attempt=1
  while true; do
    if registry_has "$name"; then
      return 0
    fi
    if [ "$elapsed" -ge "$REGISTRY_WAIT_SECONDS" ]; then
      return 1
    fi
    local remaining=$((REGISTRY_WAIT_SECONDS - elapsed))
    local sleep_for=$delay
    if [ "$sleep_for" -gt "$remaining" ]; then
      sleep_for=$remaining
    fi
    echo "Waiting for registry to show ${name}@${VERSION} (attempt ${attempt}, still processing, ${elapsed}s elapsed)..."
    sleep "$sleep_for"
    elapsed=$((elapsed + sleep_for))
    if [ "$delay" -lt 60 ]; then
      delay=$((delay * 2))
      if [ "$delay" -gt 60 ]; then
        delay=60
      fi
    fi
    attempt=$((attempt + 1))
  done
}

warn_still_processing() {
  local name="$1"
  echo "::warning::Published ${name}@${VERSION}, but npm view still does not show it. npm is still processing the package. Continuing with the release commit, tag, and GitHub Release."
}

publish_pkg() {
  local dir="$1"
  local name="$2"
  echo ""
  echo ">>> Publishing ${name}@${VERSION} from ${dir}"
  local log
  log="$(mktemp)"

  if registry_has "$name"; then
    echo "Already on npm: ${name}@${VERSION}. Continuing."
    rm -f "$log"
    return 0
  fi

  # Publish from the package directory so pnpm treats it as a single package
  set +e
  (
    cd "$dir"
    # --no-git-checks: CI tree may be dirty after version bump
    pnpm publish --access public --no-git-checks --tag "$TAG"
  ) >"$log" 2>&1
  local code=$?
  set -e
  cat "$log"

  if [ "$code" -ne 0 ]; then
    if grep -qiE "cannot publish over|previously published" "$log"; then
      if wait_for_registry "$name"; then
        echo "Already on npm: ${name}@${VERSION}. Continuing."
        rm -f "$log"
        return 0
      fi
      warn_still_processing "$name"
      rm -f "$log"
      return 0
    fi
    echo "::error::pnpm publish failed for ${name} (exit ${code})"
    if grep -qiE "(404|not found|permission|access|403|unauthorized|E404)" "$log"; then
      cat <<'EOM' >&2
::error::Publish failed with a 404/403-style error from npm.
This usually means the NPM_TOKEN secret lacks permission to publish to the @structured-vibe-coding scope.

Common causes (2026+):
- Using a classic token that bypasses 2FA (npm is restricting these for direct publishing).
- The token does not have "Read and write" for Packages on the scoped packages.
- The token belongs to an account that is not an owner/maintainer of @structured-vibe-coding/*.

Fix:
1. On npmjs.com, create a new **Granular Access Token** (not a classic token).
   - Go to: https://www.npmjs.com/settings/<your-username>/tokens
   - Choose "Granular Access Token"
   - Packages → Read and Write
   - Limit to the @structured-vibe-coding packages you maintain, or "All packages you maintain".
2. Copy the token.
3. In GitHub: Settings → Secrets and variables → Actions → update the NPM_TOKEN secret.
4. Re-run the workflow.

See also: https://github.blog/changelog/2026-07-08-npm-install-time-security-and-gat-bypass2fa-deprecation/
EOM
    fi
    rm -f "$log" packages/core/.npmrc packages/cli/.npmrc
    exit "$code"
  fi

  if grep -qi "no new packages that should be published" "$log"; then
    if wait_for_registry "$name"; then
      echo "Already on npm: ${name}@${VERSION}. Continuing."
      rm -f "$log"
      return 0
    fi
    echo "::error::pnpm skipped ${name}@${VERSION}. Is this version already on npm?"
    rm -f "$log" packages/core/.npmrc packages/cli/.npmrc
    exit 1
  fi

  if ! wait_for_registry "$name"; then
    warn_still_processing "$name"
    rm -f "$log"
    return 0
  fi

  echo "OK: ${name}@${VERSION} is on npm"
  rm -f "$log"
}

publish_pkg "packages/core" "@structured-vibe-coding/core"
publish_pkg "packages/cli" "@structured-vibe-coding/cli"

rm -f packages/core/.npmrc packages/cli/.npmrc

echo ""
echo "Done."
echo "  npm i -g @structured-vibe-coding/cli@${VERSION}"
