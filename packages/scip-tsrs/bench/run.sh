#!/usr/bin/env bash
# Runs the benchmarks of BENCHMARKS.md: scip-tsrs and scip-typescript 0.6.2 on
# the repositories of repos.tsv, in a Linux container at fixed memory limits.
# With --parity, it makes the parity report of PARITY.md from the same runs.
#
# Usage: bench/run.sh [options]   (from packages/scip-tsrs)
#   --results <dir>     the folder of the results (default ~/.cache/scip-tsrs-bench).
#                       Each start of the script writes a new subfolder
#                       <date>-<time>-<commit>; the tarballs are shared.
#   --repos <a,b>       only these names of repos.tsv (default: all)
#   --indexers <a,b>    scip-tsrs and/or scip-typescript (default: both)
#   --limits "<l> ..."  container memory limits in GB (default "2g 4g 8g 32g:16000").
#                       `<limit>:<heap MB>` gives scip-typescript that Node heap.
#                       Else scip-typescript gets the heap that codesearch
#                       calculates for a container with that limit.
#   --runs <n>          runs of each indexer, repository and limit (default 2)
#   --parity            the parity harness (ADR-077, decision 7): one run of
#                       each indexer at "32g:16000" (--limits and --runs do not
#                       apply), and then, on the host, `scip_diff` of
#                       packages/scip-diff and `scip lint` of the pinned scip on
#                       the two indexes. The indexes, the diffs and the lint
#                       outputs stay in the folder of the start, and parity.md
#                       has the report of bench/parity.py. After a report that
#                       passes, the script deletes the indexes (2.6 GB).
#   --keep-indexes      with --parity: keep the indexes also after a pass
#
# It needs bash, curl, git and docker. --parity also needs cargo (with the
# toolchain of packages/scip-diff) and shasum. It uses the docker of DOCKER_HOST, else
# the default Colima VM. It does not change the docker context.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
package=$(dirname "$here")
results=$HOME/.cache/scip-tsrs-bench
repos_filter=""
indexers="scip-tsrs scip-typescript"
limits="2g 4g 8g 32g:16000"
runs=2
parity=0
keep_indexes=0
while [ $# -gt 0 ]; do
  case "$1" in
    --results) results=$2; shift 2 ;;
    --repos) repos_filter=",$2,"; shift 2 ;;
    --indexers) indexers=${2//,/ }; shift 2 ;;
    --limits) limits=$2; shift 2 ;;
    --runs) runs=$2; shift 2 ;;
    --parity) parity=1; shift ;;
    --keep-indexes) keep_indexes=1; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
if [ "$parity" = 1 ]; then
  # One index of each indexer at one limit: both are deterministic, and
  # parity.py reads one run of each indexer and repository.
  runs=1
  indexers="scip-tsrs scip-typescript"
  limits="32g:16000"
fi
export DOCKER_HOST=${DOCKER_HOST:-unix://$HOME/.colima/default/docker.sock}
mkdir -p "$results/tarballs"
results=$(cd "$results" && pwd)

# The image: scip-tsrs from the source of this checkout.
commit=$(git -C "$package" rev-parse HEAD)
if [ -n "$(git -C "$package" status --porcelain -- .)" ]; then
  commit="$commit-dirty"
fi
image="scip-tsrs-bench:${commit:0:12}"
out="$results/$(date +%Y%m%d-%H%M%S)-${commit:0:12}"
mkdir -p "$out/runs" "$out/indexes"
docker build -f "$here/runner.Dockerfile" -t "$image" "$package"
src_volume=scip-tsrs-bench-src
# Each start has its own output volume: a run empties the volume after it,
# so a shared volume loses the index of a run of another start.
out_volume=scip-tsrs-bench-out-$(basename "$out")
docker volume create "$src_volume" >/dev/null
docker volume create "$out_volume" >/dev/null
trap 'docker volume rm -f "$out_volume" >/dev/null' EXIT

# The heap of nodeIndexerHeapMb (apps/codesearch/src/domain/indexing/
# scipIndexers.ts) for a container with this limit, with the default indexer
# concurrency of 2.
codesearch_heap_mb() {
  local heap=$(($1 * 8 / 10 - 1024 - 640 - 256))
  [ "$heap" -lt 512 ] && heap=512
  [ "$heap" -gt 8192 ] && heap=8192
  echo "$heap"
}

limit_mb() {
  case "$1" in
    *g) echo $((${1%g} * 1024)) ;;
    *) echo "a limit is <n>g, not $1" >&2; exit 2 ;;
  esac
}

selected_repos() {
  grep -v '^#' "$here/repos.tsv" | while IFS=$'\t' read -r name repo sha args; do
    if [ -z "$repos_filter" ] || [[ "$repos_filter" == *",$name,"* ]]; then
      printf '%s\t%s\t%s\t%s\n' "$name" "$repo" "$sha" "$args"
    fi
  done
}

# The checkouts: GitHub tarballs, extracted into a Docker volume. The runs
# read them from the volume, not from a host folder: a host folder in the
# Colima VM keeps a host file handle open for each file that the VM caches.
while IFS=$'\t' read -r name repo sha args; do
  tarball="${repo//\//-}-$sha.tar.gz"
  if [ ! -f "$results/tarballs/$tarball" ]; then
    curl -fsSL --retry 3 -o "$results/tarballs/$tarball.part" \
      "https://codeload.github.com/$repo/tar.gz/$sha"
    mv "$results/tarballs/$tarball.part" "$results/tarballs/$tarball"
  fi
  docker run --rm --network none -v "$src_volume:/src" \
    -v "$results/tarballs:/tarballs:ro" "$image" sh -ec "
      test -d /src/$name-$sha && exit 0
      rm -rf /src/$name-$sha.part && mkdir /src/$name-$sha.part
      tar -xzf /tarballs/$tarball --strip-components=1 -C /src/$name-$sha.part
      mv /src/$name-$sha.part /src/$name-$sha"
done < <(selected_repos)

# The machine and the tool versions.
{
  echo "scip-tsrs commit: $commit"
  echo "image: $image $(docker image inspect --format '{{.Id}}' "$image")"
  if [ "$(uname -s)" = Darwin ]; then
    echo "host: $(sysctl -n machdep.cpu.brand_string), $(sysctl -n hw.ncpu) CPUs," \
      "$(($(sysctl -n hw.memsize) / 1073741824)) GiB, macOS $(sw_vers -productVersion)"
  else
    echo "host: $(uname -srm), $(nproc) CPUs"
  fi
  docker info --format 'docker VM: {{.NCPU}} CPUs, {{.MemTotal}} bytes, {{.OperatingSystem}}, kernel {{.KernelVersion}}, {{.Architecture}}, cgroup v{{.CgroupVersion}}'
  docker run --rm --network none "$image" sh -c \
    'echo "node $(node --version), scip-typescript $(scip-typescript --version), pnpm $(pnpm --version)"'
} > "$out/machine.txt"
cat "$out/machine.txt"

# The runs, one at a time.
for run in $(seq 1 "$runs"); do
  while IFS=$'\t' read -r name repo sha args; do
    for spec in $limits; do
      limit=${spec%%:*}
      mb=$(limit_mb "$limit")
      heap=$(codesearch_heap_mb "$mb")
      [ "$spec" != "$limit" ] && heap=${spec#*:}
      for indexer in $indexers; do
        id="$name.$indexer.$limit.$run"
        env=()
        [ "$indexer" = scip-typescript ] && env=(-e "NODE_OPTIONS=--max-old-space-size=$heap")
        echo "== $id"
        # Word splitting of $args is intended: it holds the arguments.
        # shellcheck disable=SC2086
        docker run --rm --network none --memory "$limit" --memory-swap "$limit" \
          -v "$src_volume:/src:ro" -v "$out_volume:/out" -v "$out/runs:/results" \
          -w "/src/$name-$sha" ${env[@]+"${env[@]}"} "$image" \
          python3 /usr/local/bin/measure.py "/results/$id.measure.json" \
          "$indexer" index --output "/out/$id.scip" $args \
          > "$out/runs/$id.log" 2>&1 || true
        cat "$out/runs/$id.measure.json"; echo
        # The counts of an index of a run that did not complete are not
        # values of the indexer, so the script counts only exit 0. The parity
        # harness keeps the index of a run with exit 0. Then the script
        # removes all files of the run, also the temporary file of a stopped
        # scip-tsrs run.
        docker run --rm --network none -v "$out_volume:/out" -v "$out/runs:/results" \
          -v "$out/indexes:/indexes" "$image" sh -ec "
            rm -f /results/$id.counts.json
            if grep -q '\"exitCode\": 0,' /results/$id.measure.json; then
              python3 /usr/local/bin/count.py /out/$id.scip /results/$id.counts.json
              if [ $parity = 1 ]; then cp /out/$id.scip /indexes/$name.$indexer.scip; fi
            fi
            find /out -mindepth 1 -delete"
        printf '{"repo": "%s", "github": "%s", "commit": "%s", "args": "%s", "indexer": "%s", "limitMb": %s, "heapMb": %s, "run": %s, "scipTsrsCommit": "%s"}\n' \
          "$name" "$repo" "$sha" "$args" "$indexer" "$mb" \
          "$([ "$indexer" = scip-typescript ] && echo "$heap" || echo null)" \
          "$run" "$commit" > "$out/runs/$id.meta.json"
      done
    done
  done < <(selected_repos)
done

docker run --rm --network none -v "$out:/results" "$image" \
  python3 /usr/local/bin/report.py /results/runs /results/machine.txt > "$out/report.md"
echo "The report is in $out/report.md"
[ "$parity" = 1 ] || exit 0

# The parity harness, on the host: the checkouts as source text for the
# samples, `scip_diff` with its defaults, and `scip lint` of the pinned scip
# (../scip-cli.txt) on the index of each indexer.
(cd "$package/../scip-diff" && cargo build --release --locked)
scip_diff=$package/../scip-diff/target/release/scip_diff
"$package/scripts/install-scip.sh" "$results/bin" >/dev/null
mkdir -p "$out/parity" "$results/checkouts"
while IFS=$'\t' read -r name repo sha args; do
  checkout="$results/checkouts/$name-$sha"
  if [ ! -d "$checkout" ]; then
    rm -rf "${checkout:?}.part" && mkdir "$checkout.part"
    tar -xzf "$results/tarballs/${repo//\//-}-$sha.tar.gz" --strip-components=1 -C "$checkout.part"
    mv "$checkout.part" "$checkout"
  fi
  for indexer in scip-tsrs scip-typescript; do
    index="$out/indexes/$name.$indexer.scip"
    [ -f "$index" ] || continue
    # Exit 1 is a lint with problems; parity.py reads the exit code.
    status=0
    "$results/bin/scip" lint "$index" > "$out/parity/$name.$indexer.lint.txt" 2>&1 || status=$?
    echo "$status" > "$out/parity/$name.$indexer.lint.exit"
  done
  if [ -f "$out/indexes/$name.scip-typescript.scip" ] && [ -f "$out/indexes/$name.scip-tsrs.scip" ]; then
    "$scip_diff" "$out/indexes/$name.scip-typescript.scip" "$out/indexes/$name.scip-tsrs.scip" \
      --source-root "$checkout" --differences "$out/parity/$name.differences.jsonl" \
      > "$out/parity/$name.diff.txt"
  fi
done < <(selected_repos)
# The tests of the rules of parity.py, then the report. parity.py exits 1
# when a run failed, a difference has no known class, the differences of a
# class are not those of the baseline, or scip lint finds an error of
# scip-tsrs that is not a known lint class.
docker run --rm --network none -v "$here:/bench:ro" "$image" \
  python3 -B /bench/parity_test.py
status=0
docker run --rm --network none -v "$out:/results" -v "$results/checkouts:/checkouts:ro" \
  -v "$here:/bench:ro" "$image" python3 -B /bench/parity.py /results /checkouts \
  /bench/parity-baseline.tsv > "$out/parity.md" || status=$?
sed -n '/^## Result/,/^The counts/p' "$out/parity.md"
echo "The parity report is in $out/parity.md"
# The indexes of a failed report stay for the diagnosis.
if [ "$status" = 0 ] && [ "$keep_indexes" = 0 ]; then
  rm -rf "${out:?}/indexes"
fi
exit "$status"
