"""The receipts: one public record for each run behind a published result (README.md, "The receipts").

  python receipts.py --keys FILE [--runs DIR] [--site SITE_JSON] --out DIR

It reads the run folders of each step (`receipts.json`), and writes
`step-NN.json`. A receipt holds the answer, the score, the verdict of the
judge panel for each claim, the cost, the tokens, the turns and the count of
the tool calls. It holds no transcript (the CTO, 2026-12-12). A task that is
not in `tasks/` with the split of the step (a sealed task, or a task that a
check dropped) gives no receipt.

The publish gate, for each text (ADR-075 decision 14):
1. An answer of the arm tools-rovo gets the Apache URL of each record of the
   private Cloud site. The other names of that site become a marker.
2. The exact value of each credential in FILE (a line `NAME=VALUE` for each
   key of the runs: the model key, each bench key and the Atlassian token)
   becomes a marker.
3. The secret scrub of ADR-072 runs on the rest, with the converter of the
   backend (`pnpm checks:prepare converter`).
It writes nothing when a value of FILE or a name of the site is still there.
"""

import argparse
import json
import re
import subprocess
from pathlib import Path

from record import read_json, read_trial_json
from rovo_load import vendor_citations
from tiers import split_of

BENCH = Path(__file__).resolve().parent
TASKS = BENCH.parent / "tasks"
CONVERTER = BENCH.parents[2] / "apps/backend/converter/target/release/ctxpipe-convert"
# The fields of a run record that a receipt keeps as they are.
FIELDS = ("model", "task", "trial", "attempt", "score", "valid", "errorClass", "stopReason", "turns", "agentSeconds", "tokens", "toolCalls", "innerToolCalls", "mcpCalls", "argErrors", "ownServiceErrors", "goldListed", "goldOpened", "goldCount")


def answer_of(trial):
    """The answer of a run, or None. The verifier keeps it for the judge, but
    not when the agent abstained: then it comes from the transcript, and it
    must have the length that the verifier saw."""
    facts = read_trial_json(trial / "verifier" / "facts.json")
    if "answer" in facts:
        return facts["answer"]
    texts = []
    for line in (trial / "agent" / "claude-code.txt").read_text(errors="replace").splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get("type") == "result":
            texts.append(event.get("result") or "")
        content = event.get("message", {}).get("content") if event.get("type") == "assistant" else None
        for call in (c for c in content or [] if c.get("type") == "tool_use"):
            if call["name"] == "Write":
                texts.append(call["input"].get("content", ""))
            elif call["name"] == "Bash":
                # A heredoc: `cat > /app/answer.md <<'EOF'`.
                texts += [body for _, body in re.findall(r"<<-?\s*['\"]?(\w+)['\"]?\n(.*?)\n\1\b", call["input"].get("command", ""), re.DOTALL)]
    return next((t for t in reversed(texts) if abs(len(t.strip()) - facts.get("answer_chars", -9)) <= 1), None)


def receipt(run, config, site):
    trial = Path(run["trialDir"])
    answer = answer_of(trial)
    if answer and run["arm"] == "tools-rovo":
        answer = vendor_citations(answer, site)
    panel = run.get("panel") or {}
    agent = run["gatewayCostUsd"] if run["gatewayCostUsd"] is not None else run["claudeCodeCostUsd"]
    return {
        # The arm of a build: `ctx:kept` is the arm ctx of the build `kept`.
        "arm": run["arm"],
        **{key: run[key] for key in FIELDS if key in run},
        "abstained": bool(read_trial_json(trial / "verifier" / "facts.json").get("abstained")),
        "claims": panel.get("claims"),
        "citation": panel.get("citation"),
        "costUsd": {"agent": agent, "judge": run.get("panelCostUsd") or 0, "server": run["server"].get("modelCostUsd", 0)},
        "config": config,
        "answer": answer,
    }


def batch(folder):
    """The config of a run folder: the harness, and the commits of the data, the code and the builds."""
    invocation = read_json(folder / "invocation.json")
    agent = read_json(min((folder / "configs").glob("*.json")))["agents"][0]
    builds = {name: {"commit": b["sha"], "plane": b["plane"]} for name, b in (invocation.get("builds") or {}).items()}
    return {
        "model": agent["model_name"],
        "claudeCode": agent["kwargs"]["version"],
        "maxTurns": agent["kwargs"]["max_turns"],
        "runCapUsd": float(agent["kwargs"]["max_budget_usd"]),
        "repositories": invocation["corpus"]["repositories"],
        "context": invocation["corpus"]["context"],
        "builds": builds,
    }


def strings(value):
    """Each string of a JSON value, the keys too."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            yield key
            yield from strings(item)


def replaced(value, change):
    if isinstance(value, str):
        return change(value)
    if isinstance(value, list):
        return [replaced(item, change) for item in value]
    if isinstance(value, dict):
        return {change(key): replaced(item, change) for key, item in value.items()}
    return value


def scrub(texts):
    """The secret scrub of ADR-072 on each text: the `--scrub` mode of the converter."""
    if not CONVERTER.is_file():
        raise SystemExit("the receipts need the converter: run `pnpm checks:prepare converter`")
    done = subprocess.run([str(CONVERTER), "--scrub", "--max-memory-mb", "1024"], input=json.dumps({"id": 0, "texts": texts}) + "\n", env={}, capture_output=True, text=True, check=False)
    answer = json.loads(done.stdout.splitlines()[0]) if done.stdout else {}
    if len(answer.get("texts", [])) != len(texts):
        raise SystemExit(f"the secret scrub failed: {answer.get('error') or done.stderr[-300:]}")
    return answer["texts"]


def gate(value, keys):
    """The publish gate on one document. `keys`: {value: marker}."""

    def mark(text):
        # The longest first: a key can hold another one.
        for key in sorted(keys, key=len, reverse=True):
            text = text.replace(key, f"[{keys[key]}]")
        return text

    value = replaced(value, mark)
    texts = sorted(set(strings(value)))
    clean = dict(zip(texts, scrub(texts)))
    changed = sum(clean[text] != text for text in texts)
    value = replaced(value, clean.__getitem__)
    written = json.dumps(value, ensure_ascii=False)
    left = [marker for key, marker in keys.items() if key in written or json.dumps(key, ensure_ascii=False)[1:-1] in written]
    if left:
        raise SystemExit(f"stop: the value of {', '.join(left)} is still in the receipts")
    return value, changed


def read_keys(path):
    pairs = [line.split("=", 1) for line in path.read_text().splitlines() if line.strip()]
    if not pairs or any(len(pair) != 2 or len(pair[1].strip()) < 8 for pair in pairs):
        raise SystemExit(f"{path}: give a line NAME=VALUE for each key of the runs")
    return {value.strip(): name.strip() for name, value in pairs}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--keys", type=Path, required=True, help="the file with each credential of the runs (NAME=VALUE); it stays private")
    parser.add_argument("--runs", type=Path, default=Path.home() / ".cache/ctxpipe-bench/runs", help="the folder of the run folders")
    parser.add_argument("--site", type=Path, default=Path.home() / ".cache/ctxpipe-bench/flink/rovo/site.json", help="site.json of the Cloud site of the arm tools-rovo")
    parser.add_argument("--steps", type=Path, default=BENCH / "receipts.json", help="the title, the twin, the split and the run folders of each step")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    keys = read_keys(args.keys)
    site = read_json(args.site)
    for name in ("site", "cloudId", "accountId", "jiraServerId"):
        if site.get(name):
            keys[site[name]] = "ATLASSIAN_SITE"
    for person in site.get("people") or []:
        keys[person] = "ATLASSIAN_SITE"
    documents = {}
    for step, entry in json.loads(args.steps.read_text()).items():
        public = {p.name for p in (TASKS / entry["twin"]).iterdir() if (p / "task.toml").is_file() and split_of(p) == entry["split"]}
        configs, runs, skipped = {}, {}, 0
        for folder in entry["folders"]:
            configs[folder] = batch(args.runs / folder)
            for run in map(json.loads, (args.runs / folder / "runs.jsonl").read_text().splitlines()):
                # A later batch holds some runs of an earlier one again (from the cache).
                key = (run["arm"], run["task"], run["trial"])
                if run["task"] not in public:
                    skipped += 1
                elif run["errorClass"] not in ("infra", "refused"):
                    runs.setdefault(key, receipt(run, folder, site))
        document = {"step": step, "title": entry["title"], "twin": entry["twin"], "split": entry["split"], "configs": configs, "runs": [runs[key] for key in sorted(runs)]}
        documents[step], changed = gate(document, keys)
        print(f"{step}: {len(runs)} runs, {skipped} runs of other tasks left out, {changed} texts scrubbed, {sum(r['answer'] is None for r in runs.values())} with no answer text")
    # Nothing is written before each step passed the gate.
    args.out.mkdir(parents=True, exist_ok=True)
    for step, document in documents.items():
        runs = document.pop("runs")
        head = json.dumps(document, indent=2, ensure_ascii=False)[:-2]
        lines = ",\n".join("    " + json.dumps(run, ensure_ascii=False) for run in runs)
        (args.out / f"{step}.json").write_text(f'{head},\n  "runs": [\n{lines}\n  ]\n}}\n')


if __name__ == "__main__":
    main()
