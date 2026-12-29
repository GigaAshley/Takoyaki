#!/usr/bin/env bash
# Attack-tests the relay isolation add-on on a throwaway relay built from
# docker/Synapse.Dockerfile. Never touches a live relay.
#   docker/synapse/test/run.sh            (from the repo root; needs docker + python3)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
image=skynet-synapse:isolation-test
name=relay-isolation-test-$$
port=${RELAY_TEST_PORT:-18118}
data=$(mktemp -d)
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; docker run --rm -v "$data:/data" --entrypoint rm "$image" -rf /data/* 2>/dev/null || true; rm -rf "$data"; }
trap cleanup EXIT

python3 -I "$here/unit_reach_limit.py"
docker build -q -f "$repo/docker/Synapse.Dockerfile" -t "$image" "$repo" >/dev/null
docker run --rm -v "$data:/data" -e SYNAPSE_SERVER_NAME=relay.test -e SYNAPSE_REPORT_STATS=no "$image" generate >/dev/null
start() {
  docker run -d --name "$name" -p "127.0.0.1:$port:8008" -v "$data:/data" -v "$here/test-overlay.yaml:/test/overlay.yaml:ro" \
    "$image" run --config-path /data/homeserver.yaml --config-path /takoyaki/takoyaki-relay.yaml --config-path /test/overlay.yaml >/dev/null
  for _ in $(seq 60); do curl -sf "http://127.0.0.1:$port/health" >/dev/null && return 0; sleep 1; done
  docker logs "$name" | tail -40; echo "relay didn't start" >&2; exit 1
}
start
python3 -I "$here/attack.py" "http://127.0.0.1:$port" phase1
docker rm -f "$name" >/dev/null
start
python3 -I "$here/attack.py" "http://127.0.0.1:$port" phase2
