#!/usr/bin/env bash
set -euo pipefail
node scripts/check-database-scope.mjs
# C-11a: the same pnpm must first accept the fixture, then reject changed inputs.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
(
  cd "$tmp"
  echo '{"name":"lock-control","private":true}' > package.json
  echo 'lockfileVersion: "9.0"' > pnpm-lock.yaml
  pnpm install --offline --lockfile-only --ignore-scripts --no-frozen-lockfile
  pnpm install --offline --frozen-lockfile --ignore-scripts
  echo '{"name":"lock-control","private":true,"dependencies":{"example":"1.0.0"}}' > package.json
  if pnpm install --offline --frozen-lockfile --ignore-scripts > log 2>&1; then exit 1; fi
  grep -q ERR_PNPM_OUTDATED_LOCKFILE log
)

image=zricethezav/gitleaks@sha256:e1b35e12a8c6fa8901f060459cfb6b2fc4c484d3afbe3b029733a3bbfab07055
scan() {
  docker run --rm -i --network none -v "$PWD:/repo:ro" -w /repo \
    -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0=/repo \
    "$image" "$@" --redact=100 --no-banner --config scripts/secret-policy.toml --exit-code 42
}
for sample in "AKIA"ABCDEFGHIJKLMNOP "client_"secret="abcdefghijklmnopqrstuvwxyz0123456789"; do
  code=0
  printf '%s\n' "$sample" | scan stdin || code=$?
  [[ $code == 42 ]] || exit 1
done
test "$(git rev-parse --is-shallow-repository)" = false
scan git --log-opts=HEAD
test -s apps/web/dist/index.html
scan dir apps/web/dist
