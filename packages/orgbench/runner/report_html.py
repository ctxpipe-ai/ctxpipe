"""The report of a user org as one HTML file, with the charts of the OrgBench blog post (CTX-2118).

`write_html` reads the records of a run folder with the arms `ctx`, `tools`,
`checkout` and `oracle`. The method is that of the published results: the
score of a task is the mean of its trials, the score of an arm the mean of
its tasks, and a difference is paired by task, with a 95% bootstrap interval
over the tasks. The file holds the task ids and numbers only: no question,
no answer and no transcript.
"""

import html
import json
import math
import statistics
from pathlib import Path

from analyze import bootstrap_ci, group, smallest_effect
from record import run_key

ARMS = {"ctx": "ctxpipe", "tools": "Repo + tools", "checkout": "Checkout only", "oracle": "Right sources in the prompt"}
# The tasks below which the report warns that the set is too small for a claim.
SMALL = 40

STYLE = """
:root { color-scheme: light dark; --bg: #fff; --ink: #191919; --muted: #666; --grid: #e4e4e4; --ctx: #00b894; --tools: #f47230; --checkout: #8a8a8a; --oracle: #8a8a8a; }
@media (prefers-color-scheme: dark) { :root { --bg: #050505; --ink: #e0e0e0; --muted: #a1a1a1; --grid: #222; --ctx: #00a888; --tools: #e76624; --checkout: #757575; --oracle: #757575; } }
body { background: var(--bg); color: var(--ink); font: 15px/1.6 system-ui, sans-serif; max-width: 46rem; margin: 3rem auto; padding: 0 1.25rem; }
h1 { font-size: 1.5rem; line-height: 1.3; } h2 { font-size: 1rem; margin: 2.5rem 0 0; }
p.note, summary, figcaption, .legend { color: var(--muted); font-size: 13px; }
figure { margin: 1rem 0 0; } svg { display: block; width: 100%; overflow: visible; } svg text { fill: var(--muted); font-size: 12px; } svg text.ink { fill: var(--ink); }
.row { display: grid; grid-template-columns: 11rem 1fr 11rem; gap: 1rem; align-items: center; font-size: 13px; } .row > :last-child { text-align: right; font-variant-numeric: tabular-nums; }
.row > :first-child { overflow-wrap: anywhere; } .row:hover { background: color-mix(in srgb, var(--ink) 5%, transparent); }
.legend span { margin-right: 1.25rem; } .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; }
table { border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; } td, th { text-align: left; font-weight: normal; padding: 3px 1rem 3px 0; border-top: 1px solid var(--grid); }
@media (max-width: 38rem) { .row { grid-template-columns: 1fr auto; } .row svg { grid-column: 1 / -1; grid-row: 2; } }
"""


def signed(value):
    return f"{value:+.3f}".replace("-", "−")


def interval(ci, form=signed):
    return f"[{form(ci[0])}, {form(ci[1])}]" if ci else "(one task: no interval)"


def part(run, name):
    """One half of the score. An answer that the code scored 0 has no panel."""
    panel = run.get("panel") or {}
    if not run["score"] or panel.get("citation") is None:
        return 0.0
    return panel["citation"] if name == "citation" else statistics.fmean(panel["claims"])


def answer_cost(run):
    """What a user pays for an answer: the agent, and the model calls of ctxpipe during the search. Not the judges."""
    agent = run["gatewayCostUsd"] if run["gatewayCostUsd"] is not None else run["claudeCodeCostUsd"]
    return (agent or 0) + run["server"].get("modelCostUsd", 0)


VALUES = {"score": lambda r: r["score"], "cost": answer_cost, "citation": lambda r: part(r, "citation"), "claims": lambda r: part(r, "claims")}


def results(folder):
    """The mean of each value for each arm and task, for the tasks that each arm ran."""
    latest = {run_key(run): run for run in map(json.loads, (folder / "runs.jsonl").read_text().splitlines())}
    by_arm = {arm: group(runs, "task") for arm, runs in group(latest.values(), "arm").items()}
    tasks = sorted(set.intersection(*(set(by_arm[arm]) for arm in ARMS)))
    return {arm: {task: {name: statistics.fmean(value(r) for r in by_arm[arm][task]) for name, value in VALUES.items()} for task in tasks} for arm in ARMS}, tasks


def svg(height, *marks):
    return f'<svg height="{height}" aria-hidden="true">{"".join(marks)}</svg>'


def line(x1, x2, y1, y2, color="var(--grid)", width=1):
    return f'<line x1="{x1}" x2="{x2}" y1="{y1}" y2="{y2}" stroke="{color}" stroke-width="{width}"/>'


def dot(x, y, arm, title):
    return f'<circle cx="{x}" cy="{y}" r="6" fill="var(--{arm})" stroke="var(--bg)" stroke-width="2"><title>{html.escape(title)}</title></circle>'


def scale(low, high):
    return lambda value: f"{(value - low) / (high - low) * 100:.2f}%"


def axis(ticks, x, form):
    return svg(18, *(f'<text x="{x(t)}" y="14" text-anchor="middle">{form(t)}</text>' for t in ticks))


def row(label, chart, value):
    return f'<div class="row"><span>{label}</span>{chart}<span>{value}</span></div>'


def figure(title, note, body, head, rows, legend=()):
    keys = "".join(f'<span><i style="background:var(--{arm})"></i>{ARMS[arm]}</span>' for arm in legend)
    cells = "".join("<tr>" + "".join(f"<td>{html.escape(str(cell))}</td>" for cell in r) + "</tr>" for r in rows)
    table = "<table><tr>" + "".join(f'<th scope="col">{h}</th>' for h in head) + f"</tr>{cells}</table>"
    return f'<h2>{title}</h2><p class="note">{note}</p>' + (f'<p class="legend">{keys}</p>' if keys else "") + f"<figure>{body}</figure><details><summary>Show the numbers</summary>{table}</details>"


def forest(means, tasks):
    """The difference ctxpipe − repo + tools: the score, and each half of it."""
    rows = []
    for label, name in (("Score", "score"), ("Sources cited", "citation"), ("Claims correct", "claims")):
        deltas = [means["ctx"][t][name] - means["tools"][t][name] for t in tasks]
        rows.append((label, statistics.fmean(deltas), bootstrap_ci(deltas)))
    reach = max(0.2, *(abs(v) for _, mean, ci in rows for v in (mean, *(ci or ()))))
    step = 0.1 if reach <= 0.4 else 0.25
    edge = math.ceil(reach / step) * step
    ticks = [i * step for i in range(-round(edge / step), round(edge / step) + 1)]
    x = scale(-edge, edge)
    grid = "".join(line(x(t), x(t), 0, 32, "var(--muted)" if t == 0 else "var(--grid)") for t in ticks)
    body = "".join(
        row(label, svg(32, grid, line(x(ci[0]), x(ci[1]), 16, 16, "var(--ctx)", 2) if ci else "", dot(x(mean), 16, "ctx", f"{label}: {signed(mean)} {interval(ci)}")), f"{signed(mean)} {interval(ci)}")
        for label, mean, ci in rows
    )
    sides = svg(16, f'<text x="{x(0)}" dx="-8" y="12" text-anchor="end">tools ahead</text>', f'<text x="{x(0)}" dx="8" y="12">ctxpipe ahead</text>')
    body += row("", f"<div>{axis(ticks, x, lambda t: f'{t:g}'.replace('-', '−') if abs(t) > 1e-9 else '0')}{sides}</div>", "")
    return figure("ctxpipe against repo + tools", "Mean difference, paired by task, with its 95% interval. An interval that crosses zero shows no clear difference. The score is the mean of the two halves below it.", body, ["", "Difference", "95% interval"], [(label, signed(mean), interval(ci)) for label, mean, ci in rows])


def dumbbells(means, tasks):
    """One row for each task, sorted by the difference."""
    x, ticks = scale(0, 1), [0, 0.25, 0.5, 0.75, 1]
    grid = "".join(line(x(t), x(t), 0, 24) for t in ticks)
    ordered = sorted(tasks, key=lambda t: means["tools"][t]["score"] - means["ctx"][t]["score"])
    body, rows = "", []
    for task in ordered:
        ctx, tools = means["ctx"][task]["score"], means["tools"][task]["score"]
        color = "var(--ctx)" if ctx >= tools else "var(--tools)"
        body += row(html.escape(task), svg(24, grid, line(x(tools), x(ctx), 12, 12, color, 2), dot(x(tools), 12, "tools", f"Repo + tools {tools:.3f}"), dot(x(ctx), 12, "ctx", f"ctxpipe {ctx:.3f}")), signed(ctx - tools))
        rows.append((task, f"{ctx:.3f}", f"{tools:.3f}", signed(ctx - tools)))
    body += row("", axis(ticks, x, lambda t: f"{t:g}"), "")
    return figure("Every task", "Score of each arm, the mean of its trials, sorted by the difference. A single dot is a tie.", body, ["Task", "ctxpipe", "Repo + tools", "Difference"], rows, ("ctx", "tools"))


def headroom(scores):
    """The arms from the floor to the ceiling."""
    x = scale(0, 1)
    order = ("checkout", "tools", "ctx", "oracle")
    body = "".join(row(ARMS[arm], svg(24, f'<rect x="0" y="4" width="{x(scores[arm])}" height="16" rx="2" fill="var(--{arm})"><title>{ARMS[arm]}: {scores[arm]:.3f}</title></rect>'), f"{scores[arm]:.3f}") for arm in order)
    body += row("", axis([0, 0.25, 0.5, 0.75, 1], x, lambda t: f"{t:g}"), "")
    return figure("From the floor to the ceiling", "Mean score. The first arm has only the code, and the last one gets the right sources in its prompt.", body, ["Arm", "Score"], [(ARMS[arm], f"{scores[arm]:.3f}") for arm in order])


def cost_against_score(means, tasks):
    arms = {}
    for arm in ("tools", "ctx"):
        arms[arm] = {name: (statistics.fmean(values), bootstrap_ci(values)) for name in ("score", "cost") for values in [[means[arm][t][name] for t in tasks]]}
    top = max(v for a in arms.values() for v in (a["cost"][0], *(a["cost"][1] or ())))
    step = next(s for s in (0.02, 0.05, 0.1, 0.25, 0.5, 1) if top / s <= 5)
    edge = math.ceil(top / step) * step
    x, height = scale(0, edge), 260
    y = lambda value: round(height - value * height, 1)
    marks = [line("0", "100%", y(t), y(t)) + f'<text x="0" dx="-6" y="{y(t) + 4}" text-anchor="end">{t:g}</text>' for t in (0, 0.25, 0.5, 0.75, 1)]
    for arm, a in arms.items():
        (score, score_ci), (cost, cost_ci) = a["score"], a["cost"]
        if score_ci:
            marks.append(line(x(cost_ci[0]), x(cost_ci[1]), y(score), y(score), f"var(--{arm})", 1.5) + line(x(cost), x(cost), y(score_ci[0]), y(score_ci[1]), f"var(--{arm})", 1.5))
        # One name above its mark and one below: the two marks can be near each other.
        low, high = score_ci or (score, score)
        label = y(low) + 18 if arm == "tools" else y(high) - 9
        marks.append(dot(x(cost), y(score), arm, f"{ARMS[arm]}: {score:.3f}, ${cost:.3f}") + f'<text class="ink" x="{x(cost)}" y="{label}" text-anchor="middle">{ARMS[arm]}</text>')
    body = f'<div style="margin: 1.5rem 1rem 0 2rem">{svg(height, *marks)}<div style="height: 6px"></div>{axis([i * step for i in range(round(edge / step) + 1)], x, lambda t: f"${t:.2f}")}</div>'
    return figure("Cost of an answer against its score", "Up is a better answer, and left is a cheaper one. Lines are 95% intervals. The cost is the model spend of one answer, with no judge and no ingest.", body, ["Arm", "Score", "Cost"], [(ARMS[arm], f"{a['score'][0]:.3f}", f"${a['cost'][0]:.3f}") for arm, a in arms.items()], ("ctx", "tools"))


def write_html(folder):
    """Write `report.html` of the run folder, and return its path."""
    folder = Path(folder)
    means, tasks = results(folder)
    invocation = json.loads((folder / "invocation.json").read_text())
    scores = {arm: statistics.fmean(means[arm][t]["score"] for t in tasks) for arm in ARMS}
    deltas = [means["ctx"][t]["score"] - means["tools"][t]["score"] for t in tasks]
    mean, ci, effect = statistics.fmean(deltas), bootstrap_ci(deltas), smallest_effect(deltas)
    if ci and ci[0] > 0:
        verdict = "ctxpipe is ahead: the interval is above zero."
    elif ci and ci[1] < 0:
        verdict = "The tools are ahead: the interval is below zero."
    else:
        verdict = "This run shows no clear difference: the interval holds zero."
    limits = f"A run of this size can find a difference of about {effect:.2f} or more (80% power)." if effect is not None else "One task gives no interval."
    if len(tasks) < SMALL:
        limits += f" {len(tasks)} tasks prove that the run works. They are too few for a claim about your org: take {SMALL} tasks or more for that."
    title = f"OrgBench: {html.escape(invocation['twin'])}"
    # The exact model of each short name in the records (`sonnet`).
    names = {json.loads(line)["model"] for line in (folder / "runs.jsonl").read_text().splitlines() if line}
    models = ", ".join(html.escape(invocation.get("models", {}).get(name, name)) for name in sorted(names))
    page = [
        f'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>{title}</title><style>{STYLE}</style></head><body>',
        f"<h1>{title}</h1>",
        f"<p>On {len(tasks)} questions, the agent with ctxpipe scored {scores['ctx']:.3f}. The same agent with the code and the GitHub tools scored {scores['tools']:.3f}. The difference is <b>{signed(mean)}</b>, with a 95% interval of {interval(ci)}. {verdict}</p>",
        f'<p class="note">{limits} The model of the agent is {models}.</p>',
        forest(means, tasks), dumbbells(means, tasks), headroom(scores), cost_against_score(means, tasks),
        "</body></html>\n",
    ]
    path = folder / "report.html"
    path.write_text("\n".join(page))
    return path
