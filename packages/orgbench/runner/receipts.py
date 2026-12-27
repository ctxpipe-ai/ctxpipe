"""The receipts: one public record for each run behind a published result (README.md, "The receipts").

  python receipts.py [--runs DIR] [--site SITE_JSON] --out DIR

It reads the run folders of each step (`receipts.json`), and writes
`step-NN.json`. A receipt holds the answer, the score, the verdict of the
judge panel for each claim, the cost, the tokens, the turns and the count of
the tool calls. It holds no transcript (the CTO, 2026-12-12). A task that is
not in `tasks/` with the split of the step (a sealed task, or a task that a
check dropped) gives no receipt.

The publish gate, for each text:
1. An answer of the arm tools-rovo gets the Apache URL of each record of the
   private Cloud site. The other names of that site become a marker.
2. The secret scan (publish.py) puts a marker in place of each key value.
It writes nothing when a name of the site is still there.
"""

import argparse
import json
import re
from pathlib import Path

from publish import without_keys
from record import read_json, read_trial_json, read_trial_text
from rovo_load import vendor_citations
from tiers import split_of

BENCH = Path(__file__).resolve().parent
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
    for line in (read_trial_text(trial / "agent" / "claude-code.txt") or "").splitlines():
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


def receipt(run, folder, site):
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
        "config": folder,
        "answer": answer,
    }


def folder_config(folder, records):
    """The config of a run folder: the harness, and the commits of the data, the code and the builds."""
    invocation = read_json(folder / "invocation.json")
    # The model and the cap of one run: a folder can hold runs of more than one model.
    # A record of the cache has its config in an earlier folder.
    caps = {record["runId"]: record["runCapUsd"] for record in records}
    path = min(path for path in (folder / "configs").glob("*.json") if path.stem in caps)
    agent = read_json(path)["agents"][0]
    builds = {name: {"commit": b["sha"], "plane": b["plane"]} for name, b in (invocation.get("builds") or {}).items()}
    return {
        "model": agent["model_name"],
        "claudeCode": agent["kwargs"]["version"],
        "maxTurns": agent["kwargs"]["max_turns"],
        "runCapUsd": caps[path.stem],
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


def gate(value, site):
    """The publish gate on one document. `site`: each name of the private Cloud site."""

    def mark(text):
        # The longest first: a name can hold another one.
        for name in sorted(site, key=len, reverse=True):
            text = text.replace(name, "[ATLASSIAN_SITE]")
        return text

    texts = sorted(set(strings(value)))
    clean = dict(zip(texts, without_keys([mark(text) for text in texts])))
    changed = sum(clean[text] != text for text in texts)
    value = replaced(value, clean.__getitem__)
    if any(name in text for text in strings(value) for name in site):
        raise SystemExit("stop: a name of the private Cloud site is still in the receipts")
    return value, changed


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--runs", type=Path, default=Path.home() / ".cache/ctxpipe-bench/runs", help="the folder of the run folders")
    parser.add_argument("--site", type=Path, default=Path.home() / ".cache/ctxpipe-bench/flink/rovo/site.json", help="site.json of the Cloud site of the arm tools-rovo")
    parser.add_argument("--steps", type=Path, default=BENCH / "receipts.json", help="the title, the twin, the split and the run folders of each step")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    site = read_json(args.site)
    names = {*filter(None, (site.get(name) for name in ("site", "cloudId", "accountId", "jiraServerId"))), *(site.get("people") or [])}
    documents = {}
    for step, entry in json.loads(args.steps.read_text()).items():
        public = {p.name for p in (BENCH.parent / "tasks" / entry["twin"]).iterdir() if (p / "task.toml").is_file() and split_of(p) == entry["split"]}
        configs, runs, skipped = {}, {}, 0
        for folder in entry["folders"]:
            records = [json.loads(line) for line in (args.runs / folder / "runs.jsonl").read_text().splitlines()]
            configs[folder] = folder_config(args.runs / folder, records)
            for run in records:
                # A later batch holds some runs of an earlier one again (from the cache).
                key = (run["arm"], run["task"], run["trial"])
                if run["task"] not in public:
                    skipped += 1
                elif run["errorClass"] not in ("infra", "refused"):
                    runs.setdefault(key, receipt(run, folder, site))
        document = {"step": step, "title": entry["title"], "twin": entry["twin"], "split": entry["split"], "configs": configs, "runs": [runs[key] for key in sorted(runs)]}
        documents[step], changed = gate(document, names)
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
