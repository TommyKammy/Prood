#!/usr/bin/env bash
# Interactive first-time setup. Never receive credentials in argv or echo them.
set +x
set -euo pipefail
umask 077
case "${1:-}" in
  openai|opencode) ;;
  *) echo "Expected openai or opencode" >&2; exit 2 ;;
esac
[[ $# == 1 && -t 0 ]] || exit 2
repo=$(cd -P "$(dirname "$0")/../../.." && pwd -P)
dir="$HOME/.config/prood-ai-eval"
mkdir -p "$dir"
[[ -O "$dir" && ! -L "$dir" ]] || exit 1
cd -P "$dir"
case "$PWD/" in "$repo/"*) echo "Choose a home outside the repository" >&2; exit 1 ;; esac
chmod 700 .
file="$1.key"
[[ ! -e "$file" && ! -L "$file" ]] || { echo "Key already exists" >&2; exit 1; }
export LC_ALL=C
unset value
IFS= read -r -s -p "$1 API key: " value
printf '\n' >&2
[[ ${#value} -ge 16 && ${#value} -le 4096 && "$value" != *[![:graph:]]* ]] || exit 1
set -C
printf '%s\n' "$value" > "$file"
unset value
echo "Saved $file"
