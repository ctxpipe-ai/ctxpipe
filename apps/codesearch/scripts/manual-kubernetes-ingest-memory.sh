#!/usr/bin/env bash
set -euo pipefail

# Manual, intentionally expensive memory regression gate. This is not part of
# the default test suite; run it after significant changes to repository ingest,
# Zoekt invocation, SCIP process orchestration, hot/cold pin management, or
# index artifact handling.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
IMAGE="${KUBERNETES_MEMORY_IMAGE:-ctxpipe-codesearch:kubernetes-memory-gate}"
: "${DATABASE_URL:?A migrated disposable Postgres DATABASE_URL is required}"
: "${AUTH_SECRET:?AUTH_SECRET is required}"
GATE_ORG_ID="org_manual_$$"
KUBERNETES_REPOSITORY="https://github.com/kubernetes/kubernetes.git"
KUBERNETES_SHA="0f29094e5b73085e3802ecc1298ecae13866bfe6" # v1.36.3

# Provisional MEMORY_MAX carried from the pre-hot/cold kubernetes@v1.36.3
# calibration (cgroup peak ~5158 MiB → 5670m). The gate now exercises empty
# zoekt-hot, cold-only shard writes, sequential Zoekt-then-SCIP, and
# GOMAXPROCS=2 / GOGC=50 — re-run this script where Docker is available and
# update MEMORY_MAX from the printed peak (+ ≤512 MiB headroom) before raising
# the ceiling. Do not treat 5670m as a new-model calibration.
MEMORY_MAX="5670m"

for command in docker git; do
  if ! command -v "${command}" >/dev/null 2>&1; then
    echo "manual-kubernetes-memory: required command not found: ${command}" >&2
    exit 1
  fi
done
if ! docker info >/dev/null 2>&1; then
  echo "manual-kubernetes-memory: Docker is not running" >&2
  exit 1
fi

# Under the home folder: Colima and Docker Desktop share it with the Docker
# VM, but not the macOS TMPDIR (/var/folders), so a bind mount of it fails.
mkdir -p "${HOME}/.cache"
WORK_DIR="$(mktemp -d "${HOME}/.cache/ctxpipe-kubernetes-memory.XXXXXX")"
CONTAINER_NAME="ctxpipe-kubernetes-memory-$$"
GO_CACHE_DIR="${KUBERNETES_MEMORY_GO_CACHE:-${WORK_DIR}}"
mkdir -p "${GO_CACHE_DIR}/go-cache" "${GO_CACHE_DIR}/go-mod"
# The scope folder of the repository has a keyed name (config/paths.ts), so
# the checks below find the checkout after the run.
REPO_CACHE="${WORK_DIR}/data/repo-cache"
# Cold durable shards (zoekt-index writes here). Hot is a sibling directory of
# symlinks only — same derivation as apps/codesearch/src/config/paths.ts.
ZOEKT_DIR="${WORK_DIR}/data/zoekt-index"
ZOEKT_HOT_DIR="${WORK_DIR}/data/zoekt-hot"

# The label of a test container (scripts/ci/test-containers.mjs).
TEST_LABEL="ai.ctxpipe.test=${CTXPIPE_TEST_OWNER:-$(hostname)/$$}"

cleanup() {
  docker rm -f -v "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  # Docker Desktop preserves host ownership; repair those files on the host.
  if chmod -R u+rwX "${WORK_DIR}" 2>/dev/null && rm -rf "${WORK_DIR}" 2>/dev/null; then
    return
  fi
  # On Linux the root container can own read-only cache directories instead.
  docker run --rm --label "${TEST_LABEL}" --network none --user root --entrypoint sh \
    -v "${WORK_DIR}:/cleanup" "${IMAGE}" \
    -c 'chmod -R u+rwX /cleanup && find /cleanup -mindepth 1 -delete'
  rmdir "${WORK_DIR}"
}
trap cleanup EXIT INT TERM

mkdir -p "${REPO_CACHE}" "${ZOEKT_DIR}" "${ZOEKT_HOT_DIR}" "${WORK_DIR}/go-build" "${WORK_DIR}/go-cache" "${WORK_DIR}/go-mod" "${WORK_DIR}/tmp"

# Seed an unrelated cold shard so the gate proves ingest does not copy/load it
# into hot (zoekt-webserver is not started here; Bun must not write real files
# into zoekt-hot during index).
printf 'unrelated-cold-shard\n' >"${ZOEKT_DIR}/other%2Frepo_v16.00000.zoekt"

# The clone phase makes the shared clone and the checkout worktree (cache
# layout 2), with a shallow fetch of the pinned commit.

cat >"${WORK_DIR}/run-ingest.ts" <<EOF
import { getIndexerProcessConcurrency } from "/app/apps/codesearch/src/domain/indexing/capacityEnv.ts"
import { indexerChildEnv } from "/app/apps/codesearch/src/domain/indexing/indexerChildEnv.ts"
import {
  phaseCloneCheckout,
  phaseDetectLanguages,
  phaseMarkCheckoutIndexed,
  phaseMergeScip,
  phaseScipLanguage,
  phaseZoekt,
  type IndexPhaseRepoContext,
} from "/app/apps/codesearch/src/domain/indexing/phases.ts"
import { zoektRepositoryName } from "/app/apps/codesearch/src/domain/zoekt/shardPrefix.ts"
import { repositoryRevisionCheckoutKey } from "/app/shared/workspace-checkout.ts"
import { repoCheckoutPath, repoSharedClonePath, scipIndexPath } from "/app/apps/codesearch/src/domain/repositories/paths.ts"
const checkoutKey = repositoryRevisionCheckoutKey("${KUBERNETES_SHA}")

import { createDb, withOrgDbContext } from "/app/apps/codesearch/src/db/client.ts"
import { parseEnv } from "/app/apps/codesearch/src/config/env.ts"
import { repositories, repositoryCheckouts } from "/app/apps/codesearch/src/db/schema.ts"
import { eq } from "/app/apps/codesearch/node_modules/drizzle-orm/index.js"
const db = createDb(parseEnv(process.env))
const orgId = "${GATE_ORG_ID}"
await db.\$client.query(
  "insert into organizations (id, name, slug, created_at) values (\$1, \$1, \$1, now())",
  [orgId],
)
const indexedCheckout = await withOrgDbContext(db, orgId, async (tx) => {
  await tx.insert(repositories).values({
    id: orgId + "_repo", orgId, name: "Kubernetes memory gate", gitUrl: "${KUBERNETES_REPOSITORY}",
  })
  const [checkout] = await tx.insert(repositoryCheckouts).values({
    id: orgId + "_checkout", orgId, repositoryId: orgId + "_repo", checkoutKey, ref: "${KUBERNETES_SHA}",
  }).returning()
  if (!checkout) throw new Error("Missing memory gate checkout")
  return checkout
})

if (getIndexerProcessConcurrency() !== 2) {
  throw new Error(
    "Memory gate requires an indexer process concurrency of 2; configured " +
      getIndexerProcessConcurrency(),
  )
}

const goEnv = indexerChildEnv()
if (goEnv.GOMAXPROCS !== "2" || goEnv.GOGC !== "50") {
  throw new Error(
    "Memory gate requires default indexer GOMAXPROCS=2 GOGC=50; got GOMAXPROCS=" +
      goEnv.GOMAXPROCS +
      " GOGC=" +
      goEnv.GOGC,
  )
}

const ctx: IndexPhaseRepoContext = {
  db,
  checkoutKey,
  orgId: "${GATE_ORG_ID}",
  repoId: orgId + "_repo",
  repoGitUrl: "${KUBERNETES_REPOSITORY}",
  // A public HTTPS remote: codesearch clones only with a GitHub token or a
  // plain git remote that the backend checked (CTX-815).
  plainGit: { url: "${KUBERNETES_REPOSITORY}", http: false },
  clonePath: repoCheckoutPath(orgId, orgId + "_repo", checkoutKey),
  sharedClonePath: repoSharedClonePath(orgId, orgId + "_repo"),
  scipIndexPath: scipIndexPath(orgId, orgId + "_repo", checkoutKey),
  zoektRepoId: indexedCheckout.zoektRepoId,
  zoektName: zoektRepositoryName({
    checkoutKey,
    orgId: "${GATE_ORG_ID}",
    repoId: orgId + "_repo",
  }),
  repoName: "kubernetes/kubernetes",
  repoUrl: "${KUBERNETES_REPOSITORY}",
}

try {
  const checkout = await phaseCloneCheckout(ctx, {
    targetHash: "${KUBERNETES_SHA}",
  })
  await phaseZoekt(ctx)
  const languages = await phaseDetectLanguages(ctx, {
    ingestMode: checkout.ingestMode,
    changedPaths: checkout.changedPaths,
    deletedPaths: checkout.deletedPaths,
    renames: checkout.renames,
  })
  await Promise.all(
    languages.languagesToIndex.map((language) =>
      phaseScipLanguage(ctx, {
        language,
        detectedLanguages: languages.detectedLanguages,
      }),
    ),
  )
  await phaseMergeScip(ctx, {
    detectedLanguages: languages.detectedLanguages,
    languagesToMerge: languages.languagesToIndex,
  })
  await phaseMarkCheckoutIndexed(ctx)
  const completed = await withOrgDbContext(db, orgId, (tx) =>
    tx.select().from(repositoryCheckouts).where(eq(repositoryCheckouts.id, indexedCheckout.id)),
  )
  if (completed[0]?.commitSha !== "${KUBERNETES_SHA}") throw new Error("Checkout publication did not persist")
  if (checkout.targetHash !== "${KUBERNETES_SHA}") {
    throw new Error("Indexed unexpected commit: " + checkout.targetHash)
  }
  console.log(
    JSON.stringify({
      targetHash: checkout.targetHash,
      ingestMode: checkout.ingestMode,
      detectedLanguages: languages.detectedLanguages,
      languagesToIndex: languages.languagesToIndex,
    }),
  )
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  await withOrgDbContext(db, orgId, async (tx) => {
    await tx.delete(repositoryCheckouts).where(eq(repositoryCheckouts.orgId, orgId))
    await tx.delete(repositories).where(eq(repositories.orgId, orgId))
  })
  await db.\$client.query("delete from organizations where id = \$1", [orgId])
  await db.\$client.end()
}
process.exit(process.exitCode ?? 0)
EOF

cat >"${WORK_DIR}/run-with-memory-sampler.sh" <<'EOF'
#!/usr/bin/env bash
set -uo pipefail

# The repository cache is bind-mounted into the container. Git 2.35+ refuses
# a directory whose owner uid differs from the container user (root).
git config --global --add safe.directory '*'

read_memory_bytes() {
  if [[ -r /sys/fs/cgroup/memory.current ]]; then
    read -r memory_bytes </sys/fs/cgroup/memory.current
  elif [[ -r /sys/fs/cgroup/memory/memory.usage_in_bytes ]]; then
    read -r memory_bytes </sys/fs/cgroup/memory/memory.usage_in_bytes
  else
    memory_bytes=0
  fi
  printf '%s\n' "${memory_bytes}"
}

bun run /gate/run-ingest.ts &
ingest_pid=$!
sampled_peak=0
while kill -0 "${ingest_pid}" 2>/dev/null; do
  current="$(read_memory_bytes)"
  if [[ "${current}" =~ ^[0-9]+$ ]] && (( current > sampled_peak )); then
    sampled_peak="${current}"
  fi
  sleep 1
done

wait "${ingest_pid}"
status=$?

kernel_peak=0
if [[ -r /sys/fs/cgroup/memory.peak ]]; then
  read -r kernel_peak </sys/fs/cgroup/memory.peak
elif [[ -r /sys/fs/cgroup/memory/memory.max_usage_in_bytes ]]; then
  read -r kernel_peak </sys/fs/cgroup/memory/memory.max_usage_in_bytes
fi
if [[ "${kernel_peak}" =~ ^[0-9]+$ ]] && (( kernel_peak > sampled_peak )); then
  sampled_peak="${kernel_peak}"
fi

printf '%s\n' "${sampled_peak}" >/gate/peak-memory-bytes
printf 'manual-kubernetes-memory: measured cgroup peak: %s bytes\n' "${sampled_peak}"
exit "${status}"
EOF
chmod +x "${WORK_DIR}/run-with-memory-sampler.sh"

if [[ -z "${KUBERNETES_MEMORY_IMAGE:-}" ]]; then
  echo "manual-kubernetes-memory: building ${IMAGE}"
  # shellcheck source=docker-build-image.sh
  source "${ROOT}/apps/codesearch/scripts/docker-build-image.sh"
  docker_build_image -f "${ROOT}/apps/codesearch/Dockerfile" -t "${IMAGE}" "${ROOT}"
fi
echo "manual-kubernetes-memory: image $(docker image inspect --format '{{.Id}}' "${IMAGE}")"

echo "manual-kubernetes-memory: indexing ${KUBERNETES_SHA} with ${MEMORY_MAX} limit (cold=${ZOEKT_DIR}, hot=${ZOEKT_HOT_DIR})"
set +e
docker run \
  --name "${CONTAINER_NAME}" \
  --label "${TEST_LABEL}" \
  --memory "${MEMORY_MAX}" \
  --memory-swap "${MEMORY_MAX}" \
  --mount "type=bind,src=${WORK_DIR},dst=/gate" \
  --mount "type=bind,src=${GO_CACHE_DIR}/go-cache,dst=/gate/go-cache" \
  --mount "type=bind,src=${GO_CACHE_DIR}/go-mod,dst=/gate/go-mod" \
  -e TMPDIR=/gate/tmp \
  -e GOTMPDIR=/gate/go-build \
  -e GOCACHE=/gate/go-cache \
  -e GOMODCACHE=/gate/go-mod \
  -e DATABASE_URL \
  -e AUTH_SECRET \
  -e ZOEKT_INDEX_DIR=/gate/data/zoekt-index \
  -e REPO_CACHE_DIR=/gate/data/repo-cache \
  -e CODESEARCH_DATA_TOKEN=memory-gate \
  --entrypoint /gate/run-with-memory-sampler.sh \
  "${IMAGE}"
status=$?
set -e

oom_killed="$(
  docker inspect --format '{{.State.OOMKilled}}' "${CONTAINER_NAME}" 2>/dev/null ||
    printf 'unknown'
)"
if [[ "${status}" -eq 137 || "${oom_killed}" == "true" ]]; then
  echo "manual-kubernetes-memory: FAIL: ingest was OOM-killed (exit ${status})" >&2
  exit 1
fi
if [[ "${status}" -ne 0 ]]; then
  echo "manual-kubernetes-memory: FAIL: ingest exited ${status}" >&2
  exit "${status}"
fi

CHECKOUT_DIR="$(compgen -G "${REPO_CACHE}/*/checkouts/rev-${KUBERNETES_SHA}" | head -n 1 || true)"
if [[ -z "${CHECKOUT_DIR}" ]]; then
  echo "manual-kubernetes-memory: FAIL: no checkout of ${KUBERNETES_SHA} under ${REPO_CACHE}" >&2
  exit 1
fi
SCIP_DIR="$(dirname "${CHECKOUT_DIR}")"
merged_scip="${CHECKOUT_DIR}.scip"
if [[ ! -s "${merged_scip}" ]]; then
  echo "manual-kubernetes-memory: FAIL: missing non-empty ${merged_scip}" >&2
  exit 1
fi

shopt -s nullglob
scip_shards=("${CHECKOUT_DIR}".*.scip)
if (( ${#scip_shards[@]} == 0 )); then
  echo "manual-kubernetes-memory: FAIL: no language SCIP shards under ${SCIP_DIR}" >&2
  exit 1
fi
go_shard="${CHECKOUT_DIR}.go.scip"
if [[ ! -s "${go_shard}" ]]; then
  echo "manual-kubernetes-memory: FAIL: expected non-empty Go shard ${go_shard}" >&2
  exit 1
fi
for shard in "${scip_shards[@]}"; do
  if [[ ! -s "${shard}" ]]; then
    echo "manual-kubernetes-memory: FAIL: empty SCIP shard ${shard}" >&2
    exit 1
  fi
done

if ! compgen -G "${ZOEKT_DIR}/ctxpipe%3Av1%3Aorg%3A${GATE_ORG_ID}%3Arepo%3A${GATE_ORG_ID}_repo%3Acheckout%3Arev%3A${KUBERNETES_SHA}_*.zoekt" >/dev/null; then
  echo "manual-kubernetes-memory: FAIL: no kubernetes Zoekt shards under ${ZOEKT_DIR}" >&2
  exit 1
fi

# Ingest must not pin/search, so hot should stay empty (only cold grows).
# Use find -P so dangling symlinks still count as non-empty.
hot_count="$(find -P "${ZOEKT_HOT_DIR}" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')"
if [[ "${hot_count}" != "0" ]]; then
  echo "manual-kubernetes-memory: FAIL: expected empty hot dir, found ${hot_count} entr(y/ies)" >&2
  find -P "${ZOEKT_HOT_DIR}" -mindepth 1 -maxdepth 1 -print >&2 || true
  exit 1
fi

# Unrelated cold shard must still be present (not deleted) and not copied to hot.
if [[ ! -f "${ZOEKT_DIR}/other%2Frepo_v16.00000.zoekt" ]]; then
  echo "manual-kubernetes-memory: FAIL: unrelated cold shard was removed" >&2
  exit 1
fi
if [[ -e "${ZOEKT_HOT_DIR}/other%2Frepo_v16.00000.zoekt" ]]; then
  echo "manual-kubernetes-memory: FAIL: unrelated cold shard appeared in hot" >&2
  exit 1
fi

peak_bytes="$(<"${WORK_DIR}/peak-memory-bytes")"
echo "manual-kubernetes-memory: PASS: exit 0, Zoekt cold index and ${#scip_shards[@]} SCIP shard(s); hot empty"
echo "manual-kubernetes-memory: peak=${peak_bytes} bytes (ceiling MEMORY_MAX=${MEMORY_MAX})"
