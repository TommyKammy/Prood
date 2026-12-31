#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
pilot=$PWD/apps/ai-runner/pilot
node=node@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68
box=$(mktemp -d "$HOME/.ollama/prood.XXXXXXXX")
id=prood-${box##*.}
id=$(echo "$id" | tr '[:upper:]' '[:lower:]')
cleanup() {
  docker rm -f "$id-cli" "$id-api" "$id" >/dev/null 2>&1 || true
  docker volume rm -f "$id-state" "$id-secret" "$id" >/dev/null 2>&1 || true
  rm -rf "$box"
}
trap cleanup EXIT
pnpm --filter @prood/ai-runner build
mkdir "$box/dist"
cp apps/ai-runner/dist/{cli,socket,client,model,journal,revision,runner}.js "$box/dist/"
chmod 755 "$box/dist"
docker build -q - < "$pilot/Dockerfile" > "$box/image"
node "$pilot/stage.mjs" "$box/weights"
docker volume create "$id" >/dev/null
docker run --rm --network none -v "$id:/ipc" "$node" chown 10001:10001 /ipc
safe=(--cap-drop ALL --security-opt no-new-privileges --read-only --network none)
variant=reviewed
case "${1:-check}" in
  quality|baseline) variant=original ;;
  compare|holdout) variant=structured ;;
esac
start=$SECONDS
docker run -d -e "DRAFT_VARIANT=$variant" -v "$PWD/packages/application/src/work/announcement/prompt.mjs:/prompt.mjs:ro" --name "$id" "${safe[@]}" --memory 11g --tmpfs /tmp:exec,size=512m \
  -v "$id:/ipc" -v "$box/weights:/weights:ro" -v "$pilot/adapter.mjs:/adapter.mjs:ro" "$(cat "$box/image")" >/dev/null
until docker logs "$id" | grep -qx ready; do
  [[ $(docker inspect -f '{{.State.Running}}' "$id") == true && $((SECONDS-start)) -lt 150 ]] || exit 1
  sleep 1
done
echo "ready in $((SECONDS-start))s"
docker exec "$id" sh -ec 'test "$(id -u)" = 10001 && test "$(ls /sys/class/net)" = lo && test ! -e /state && test ! -e /secret && test ! -e /var/run/docker.sock'
runner=(docker run --rm "${safe[@]}" --user 10002:10001 -v "$id:/ipc:ro" -v "$box/dist:/dist:ro")
"${runner[@]}" "$node" sh -ec 'test "$(id -u)" = 10002 && test ! -w /ipc && test ! -e /weights && test "$(ls /sys/class/net)" = lo'
"${runner[@]}" "$node" node --input-type=module -e 'import {isolated} from "/dist/socket.js"; await isolated(AbortSignal.timeout(5000))'
case "${1:-check}" in
  check) ;;
  quality|baseline|compare|holdout|reviewed|followup|generalization)
    total=$(node --input-type=module -e 'import { suite } from "./apps/ai-runner/pilot/quality.mjs"; console.log(suite(process.argv[1]).length * 3)' "$1")
    for ((i=0; i<total; i++)); do
      rc=0
      "${runner[@]}" -v "$pilot/quality.mjs:/quality.mjs:ro" "$node" node /quality.mjs "$i" "$1" || rc=$?
      if [[ $rc == 2 ]]; then
        for n in {1..50}; do
          [[ $(docker inspect -f '{{.State.Running}}' "$id") == false ]] && break
          sleep 0.1
        done
        code=$(docker inspect -f '{{.State.ExitCode}}' "$id")
        case "$code" in
          42) stage=disconnect ;;
          43) stage=timeout ;;
          44) stage=$(docker logs "$id" | tail -1) ;;
          *) exit 1 ;;
        esac
        echo "failure $i $code $stage"
        if ((i+1 == total)); then break; fi
        docker run --rm "${safe[@]}" --user 10001:10001 -v "$id:/ipc" "$node" rm -f /ipc/model.sock
        start=$SECONDS
        docker start "$id" >/dev/null
        until docker exec "$id" test -S /ipc/model.sock; do
          [[ $(docker inspect -f '{{.State.Running}}' "$id") == true && $((SECONDS-start)) -lt 150 ]] || exit 1
          sleep 1
        done
      elif [[ $rc != 0 ]]; then exit "$rc"; fi
    done
    ;;
  trial|recovery|review)
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
      -addext subjectAltName=IP:127.0.0.1 -keyout "$box/key" -out "$box/cert" 2>/dev/null
    export PROOD_TEST_DB=sqlite PILOT_MODE="$1" PILOT_BOX="$box" PILOT_NODE="$node" PILOT_ID="$id"
    if [[ "$1" == review ]]; then
      pnpm --filter @prood/web build
      pnpm exec playwright test tests/e2e/phase38-review.spec.ts --output=test-results/pilot-review
    else
      pnpm exec vitest run --project db-contracts tests/contracts/phase38-c-trial.test.ts
    fi
    ;;
  probe)
    probe=("${runner[@]}" -v "$pilot/probe.mjs:/probe.mjs:ro" "$node" node /probe.mjs)
    "${probe[@]}"
    docker exec "$id" cat /sys/fs/cgroup/memory.peak
    "${probe[@]}" cancel
    for n in {1..30}; do
      [[ $(docker inspect -f '{{.State.Running}}' "$id") == false ]] && break
      sleep 0.1
    done
    [[ $(docker inspect -f '{{.State.ExitCode}}' "$id") == 42 ]]
    [[ $(docker logs "$id" | grep -cx generating) == 2 ]]
    [[ $(docker logs "$id" | grep -cx generated) == 1 ]]
    echo "inference container stopped"
    ;;
  *) exit 2 ;;
esac
