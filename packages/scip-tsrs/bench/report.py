"""Writes the result tables of BENCHMARKS.md from the files of run.sh.

Usage: report.py <runs folder> <machine.txt>   (Markdown on stdout)

For each run, run.sh writes <id>.meta.json, <id>.measure.json, <id>.log and,
after exit 0, <id>.counts.json. The id is <repo>.<indexer>.<limit>.<run>.
MB is 1,000,000 bytes.
"""

import glob
import json
import os
import sys

runs_dir, machine_path = sys.argv[1], sys.argv[2]


def load(path):
    with open(path, encoding="utf-8") as file:
        return json.load(file)


def outcome(run):
    code = run["exitCode"]
    if code == 0:
        return "indexed"
    if code == -9:
        return "killed at the limit"
    log = run["log"]
    if "heap out of memory" in log or "Reached heap limit" in log:
        return "Node heap full"
    return f"failed (exit {code})"


runs = []
for meta_path in glob.glob(os.path.join(runs_dir, "*.meta.json")):
    base = meta_path[: -len(".meta.json")]
    run = load(meta_path)
    run.update(load(base + ".measure.json"))
    run["counts"] = load(base + ".counts.json") if os.path.exists(base + ".counts.json") else None
    with open(base + ".log", encoding="utf-8", errors="replace") as file:
        run["log"] = file.read()
    run["outcome"] = outcome(run)
    runs.append(run)
runs.sort(key=lambda r: (r["repo"], r["indexer"], r["limitMb"], r["run"]))


def mb(n):
    return f"{n / 1e6:,.0f}"


def rss(run):
    return mb(run["peakRssKiB"] * 1024)


def cpu(run):
    return f"{run['userSeconds'] + run['systemSeconds']:,.1f}"


def wall(run):
    return f"{run['wallSeconds']:,.1f}"


def limit(mb_value):
    return f"{mb_value // 1024} GB"


def run_values(values):
    """The values of the runs: one value when they are equal, else 'a / b'."""
    return values[0] if len(set(values)) == 1 else " / ".join(values)


def count_cells(counts):
    """The index size and the counts of one run, as table cells."""
    if not counts:
        return ["—"] * 5
    return [
        mb(counts["indexBytes"]),
        f"{counts['documents']:,}",
        f"{counts['occurrences']:,}",
        f"{counts['symbols']:,}",
        f"{counts['externalSymbols']:,}",
    ]


def groups():
    keys = []
    for run in runs:
        key = (run["repo"], run["indexer"])
        if key not in keys:
            keys.append(key)
    return keys


def runs_of(repo, indexer, limit_mb=None):
    return [
        r
        for r in runs
        if r["repo"] == repo and r["indexer"] == indexer and (limit_mb is None or r["limitMb"] == limit_mb)
    ]


limits = sorted({r["limitMb"] for r in runs})
largest = limits[-1]

print("## Machine\n")
print("```text")
with open(machine_path, encoding="utf-8") as file:
    print(file.read().rstrip())
print("```\n")

print(f"## Values at the {limit(largest)} limit\n")
print("Each cell gives run 1 / run 2. A count has one value when both runs have the same value.\n")
print(
    "| Repository | Indexer | Heap (MB) | Result | Wall time (s) | CPU time (s) | Peak RSS (MB) "
    "| Index size (MB) | Documents | Occurrences | Symbols | External symbols |"
)
print("| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
for repo, indexer in groups():
    limit_runs = runs_of(repo, indexer, largest)
    if not limit_runs:
        continue
    cells = [run_values(list(column)) for column in zip(*(count_cells(r["counts"]) for r in limit_runs))]
    print(
        f"| {repo} | {indexer} | {limit_runs[0]['heapMb'] or '—'} "
        f"| {run_values([r['outcome'] for r in limit_runs])} "
        f"| {' / '.join(wall(r) for r in limit_runs)} | {' / '.join(cpu(r) for r in limit_runs)} "
        f"| {' / '.join(rss(r) for r in limit_runs)} | {' | '.join(cells)} |"
    )
print()

print("## Results at each memory limit\n")
print("Each cell gives the result and the peak RSS in MB of run 1 / run 2.\n")
print("| Repository | Indexer | " + " | ".join(limit(limit_mb) for limit_mb in limits) + " |")
print("| --- | --- | " + " | ".join("---" for _ in limits) + " |")
for repo, indexer in groups():
    cells = []
    for limit_mb in limits:
        limit_runs = runs_of(repo, indexer, limit_mb)
        cells.append(" / ".join(f"{r['outcome']}, {rss(r)}" for r in limit_runs) or "—")
    print(f"| {repo} | {indexer} | " + " | ".join(cells) + " |")
print()

print("## All runs\n")
print(
    "| Repository | Indexer | Limit | Heap (MB) | Run | Result | Exit | Wall time (s) | CPU time (s) "
    "| Peak RSS (MB) | Index size (MB) | Documents | Occurrences | Symbols | External symbols |"
)
print("| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
for r in runs:
    print(
        f"| {r['repo']} | {r['indexer']} | {limit(r['limitMb'])} | {r['heapMb'] or '—'} | {r['run']} "
        f"| {r['outcome']} | {r['exitCode']} | {wall(r)} | {cpu(r)} | {rss(r)} | {' | '.join(count_cells(r['counts']))} |"
    )
svelte = {(r["repo"], r["indexer"]): r["counts"]["svelteDocuments"] for r in runs if r["counts"]}
if any(svelte.values()):
    print()
    for (repo, indexer), n in sorted(svelte.items()):
        if n:
            print(f"- {repo}, {indexer}: {n:,} of the documents are `.svelte` files.")
