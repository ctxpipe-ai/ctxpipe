#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
# The owner of the test container and of the test image: the label
# `ai.ctxpipe.test=<host>/<pid>` (scripts/ci/test-containers.mjs).
owner="${CTXPIPE_TEST_OWNER:-$(hostname)/$$}"
label=(--label "ai.ctxpipe.test=${owner}")
# Each run builds the image under a tag of its own, and removes that tag when
# it ends (CTX-1551): the image is about 12 GB, and runs of several agents
# share the Docker disk of a host. With one shared tag, each build left the
# image before it behind without a tag, and a run could start the image that
# another run had just built. An image that CTXPIPE_CODESEARCH_TEST_IMAGE
# names belongs to the caller, and stays: it has no owner label, so that the
# sweep of a later run does not remove it.
if [ -n "${CTXPIPE_CODESEARCH_TEST_IMAGE:-}" ]; then
  IMAGE="${CTXPIPE_CODESEARCH_TEST_IMAGE}"
  own_image=0
  image_label=()
else
  IMAGE="ctxpipe-codesearch:test-$(date +%s)-$$"
  own_image=1
  image_label=("${label[@]}")
fi

# --trace <dir> writes <dir>/trace.json.gz (scripts/checks/README.md), and
# --records <dir> writes <dir>/records.ndjson (one result record for each test
# file). The container writes them to the mounted directories. Root in the
# container has no DAC_OVERRIDE (the capabilities below), so it can write only
# to a directory that all users can write: the CI runner user owns these.
args=()
mount=()
selected=0
usage="Usage: run-vitest-docker.sh [--trace <dir>] [--records <dir>] [--node <file>] [--bun <file>]"
while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || { echo "$usage" >&2; exit 2; }
  case "$1" in
    --trace)
      mkdir -p "$2"
      chmod a+rwx "$2"
      mount+=(-v "$(cd "$2" && pwd):/trace")
      args+=(--trace /trace --commit "$(git -C "${ROOT}" rev-parse HEAD)")
      ;;
    --records)
      mkdir -p "$2"
      chmod a+rwx "$2"
      mount+=(-v "$(cd "$2" && pwd):/records")
      args+=(--records /records)
      ;;
    --node | --bun)
      args+=("$1" "$2")
      selected=1
      ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
  shift 2
done
[ "${#args[@]}" -eq 0 ] || args=(pnpm run test:vitest "${args[@]}")

# The image has the platform of the Docker server: linux/arm64 on an Apple
# silicon laptop and on an arm64 CI runner, linux/amd64 on an amd64 machine.
# Docker runs another platform under emulation, which is slow, so none is forced.
case "$(docker info --format '{{.Architecture}}')" in
  aarch64 | arm64) platform=linux/arm64 ;;
  x86_64 | amd64) platform=linux/amd64 ;;
  *) echo "Unsupported Docker server architecture" >&2; exit 1 ;;
esac

# CI fills .release-cache with checksum-verified release files (fetch-releases.sh).
context=()
[ ! -d "${ROOT}/.release-cache" ] || context=(--build-context "releases=${ROOT}/.release-cache")
# Remove the containers and test images of earlier runs on this host that were
# killed and could not remove their own. Docker keeps an image that a
# container uses.
node "${ROOT}/scripts/ci/test-containers.mjs" remove-orphans || true
# --init lets a signal stop the tests (Node as PID 1 ignores it). The trap
# removes the container, and the image tag of this run, also when a signal
# stops this script. Docker refuses to remove an image that a container uses.
name="ctxpipe-codesearch-test-$$"
cleanup() {
  docker rm --force --volumes "${name}" >/dev/null 2>&1 || true
  [ "${own_image}" -eq 0 ] || docker image rm -- "${IMAGE}" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# shellcheck source=docker-build-image.sh
source "${ROOT}/apps/codesearch/scripts/docker-build-image.sh"
docker_build_image --platform "${platform}" ${context[@]+"${context[@]}"} ${image_label[@]+"${image_label[@]}"} -f "${ROOT}/apps/codesearch/Dockerfile" --target test -t "${IMAGE}" "${ROOT}"
# No network: the indexers run with none in the checkout sandbox (ADR-079,
# decision 5), so each test of the image runs with none too
# (scipIndexers.realIndexers.test.ts checks it).
# The capabilities of the codesearch container at the sandbox go-live (the
# capability drops of CTX-1898, which deploys with this change): the broker
# changes the uid and the owner of job files, ends the processes of a job
# uid, and the wrapper drops its capabilities. No DAC_OVERRIDE.
caps=(--cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add CHOWN --cap-add FOWNER --cap-add KILL --cap-add SETPCAP)
docker run --platform "${platform}" --init --rm --network none "${caps[@]}" --name "${name}" "${label[@]}" ${mount[@]+"${mount[@]}"} "${IMAGE}" ${args[@]+"${args[@]}"}
if [ "$selected" -eq 0 ]; then
  bash "${ROOT}/apps/codesearch/scripts/oom-simulation.sh" "${IMAGE}"
fi
