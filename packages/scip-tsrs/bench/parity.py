"""Writes the parity report of PARITY.md from the files of `run.sh --parity`.

Usage: parity.py <folder of the start> <checkouts folder>   (Markdown on stdout)

The folder of the start has:
  runs/<id>.meta.json, <id>.measure.json, <id>.counts.json   (as for report.py)
  indexes/<repo>.<indexer>.scip
  parity/<repo>.diff.txt             the output of scip_diff
  parity/<repo>.differences.jsonl    each differing key (scip_diff --differences)
  parity/<repo>.<indexer>.lint.txt   the output of `scip lint`

The checkouts folder has <repo>-<commit>/, the source text of the examples.

Each different, missing or extra occurrence gets a class: a known difference
of ADR-077, decision 3, or an open class (`open: ...`), which is a bug until a
cause is known. A different occurrence counts once (one symbol of each index
at the same key).

It exits 1 when a run of an indexer failed, when a difference has an open
class, or when `scip lint` reports an error on the scip-tsrs index that is not
a known lint class (LINT_CLASSES).
"""

import functools
import glob
import json
import mmap
import os
import re
import sys
from collections import Counter, defaultdict

start, checkouts = sys.argv[1], sys.argv[2]
JS = (".js", ".cjs", ".mjs", ".jsx")
LIBRARY = "scip-typescript npm typescript 6.0.3 lib/"

# The classes of ADR-077, decision 3, and their causes, as the report states
# them.
CLASSES = {
    "1": (
        "Library symbols",
        "The library of TypeScript 7 declares the name in another `lib.*.d.ts` file or "
        "in another interface than the library of TypeScript 6.",
    ),
    "2": (
        "References to locals of another file",
        "scip-typescript writes a reference to a local of another file, which has no "
        "definition in the document, for example for an expando assignment "
        "(`plugin.postcss = true`) or a CommonJS `exports`. TypeScript 7 does not add "
        "that declaration, or it gives the declaration in the document.",
    ),
    "3": (
        "Counter shifts",
        "The same declaration has another `typeLiteral<N>:`, `<name><N>:` or `local <N>` "
        "number. A local that only one index has (class 2 or 5) moves the counter of "
        "the file for all later declarations.",
    ),
    "4": (
        "JavaScript semantics",
        "TypeScript 7 binds CommonJS `require`, global assignments and JSDoc in "
        "JavaScript files differently from TypeScript 6.",
    ),
    "5": (
        "Checker answers",
        "TypeScript 7 selects another declaration than TypeScript 6 for the same name, "
        "or only one of them resolves the name.",
    ),
    "6": (
        "Compiler options",
        "TypeScript 7 removed an option of the config, so a module resolves to another file or to none.",
    ),
    "7": ("Svelte", "scip-tsrs does not index `.svelte` files (decision 6)."),
}

# The `scip lint` messages that are not a defect of the index of scip-tsrs.
LINT_CLASSES = {
    "relationship target in a later document": (
        "`scip lint` 0.10.0 reads the documents in a random order (a Go map) and checks the "
        "relationships of each document before it reads the next one. Thus the count changes "
        "from run to run. The harness checks each target against the symbol information of "
        "the whole index (\"No target\")."
    ),
    "local without a definition": (
        "A reference to a local symbol that has no definition in its document (classes 2, 3 and 5). "
        "Each index writes the `SymbolInformation` of a local at its definition."
    ),
    "local with a descriptor": (
        "scip-typescript 0.6.2 writes `` local <N>`<constructor>`(). `` for the constructor of a class "
        "that is a local. scip-tsrs writes the same symbol (decision 3). The message does not name "
        "the symbol, so compare the counts of the two indexers."
    ),
    "repeated relationship of a local": (
        "`scip lint` keys the relationships by the symbol string in the whole index, but a local "
        "symbol belongs to its document. Two documents that each have a `local <N>` with a "
        "relationship to the same symbol give this warning. scip-tsrs writes more relationships "
        "of locals (decision 9), so it has more of these warnings. The lint counts a relationship "
        "only when it found its target, so this count also changes from run to run."
    ),
}


def load(path):
    with open(path, encoding="utf-8") as file:
        return json.load(file)


def read_varint(buf, i):
    result = 0
    shift = 0
    while True:
        byte = buf[i]
        i += 1
        result |= (byte & 0x7F) << shift
        if byte < 0x80:
            return result, i
        shift += 7


def fields(buf, start_at, end):
    """Yields (field number, start, end) of each length-delimited field."""
    i = start_at
    while i < end:
        key, i = read_varint(buf, i)
        number, wire_type = key >> 3, key & 7
        if wire_type == 0:
            _, i = read_varint(buf, i)
        elif wire_type == 1:
            i += 8
        elif wire_type == 5:
            i += 4
        elif wire_type == 2:
            length, i = read_varint(buf, i)
            yield number, i, i + length
            i += length
        else:
            raise ValueError(f"wire type {wire_type} at byte {i}")


def defined_symbols(path):
    """The symbols that have a SymbolInformation in a document
    (Document.symbols = 3) or in the external symbols (Index = 3)."""
    symbols = set()

    def add(buf, s, e):
        for number, fs, fe in fields(buf, s, e):
            if number == 1:
                symbols.add(bytes(buf[fs:fe]).decode("utf-8", "replace"))
                return

    with open(path, "rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as buf:
        for number, s, e in fields(buf, 0, len(buf)):
            if number == 3:
                add(buf, s, e)
            elif number == 2:
                for field, fs, fe in fields(buf, s, e):
                    if field == 3:
                        add(buf, fs, fe)
    return symbols


def shape(symbol):
    """The shape of a symbol after scip_diff: none, local (a local with a
    definition in its document, `local@<range>`), dangling (a `local N` with
    no definition in its document), library, or global."""
    if symbol is None:
        return "none"
    if symbol.startswith("local@"):
        return "local"
    if symbol.startswith("local "):
        return "dangling"
    if symbol.startswith(LIBRARY):
        return "library"
    return "global"


def without_ordinals(symbol):
    """The symbol without the numbers of the counter-based descriptors
    (`typeLiteral<N>:`, `<name><N>:`)."""
    return re.sub(r"\d+:", ":", symbol)


def name_of(symbol, local_name):
    """The name of a symbol: for a global symbol, the name of its last
    descriptor without the number of a counter-based descriptor
    (`durationsByPath0:` is `durationsByPath`); for a local with a definition,
    `local_name` of its definition range; else None."""
    kind = shape(symbol)
    if kind == "local":
        return local_name(json.loads(symbol.removeprefix("local@")))
    if kind in ("none", "dangling"):
        return None
    descriptors = symbol.split(" ", 4)[-1]
    tokens = re.findall(r"`(?:[^`]|``)*`|[^`/#.:()\[\] ]+", descriptors)
    if not tokens:
        return None
    name = tokens[-1].strip("`")
    return re.sub(r"\d+$", "", name) if descriptors.endswith(":") else name


def is_svelte(symbol):
    """A symbol of a `.svelte` file, or of the `svelte` package that
    scip-typescript 0.6.2 loads for a project with Svelte files."""
    return symbol is not None and (".svelte`/" in symbol or symbol.startswith("scip-typescript npm svelte "))


def classify(item, text, local_name):
    """The class and the cause of one difference. `item` has the path, the
    symbol of scip-typescript (`a`) and the symbol of scip-tsrs (`b`); None is
    no symbol. `text` is the source text at the range, and `local_name` gives
    the source text of a range of the document."""
    path, a, b = item["path"], item["a"], item["b"]
    sa, sb = shape(a), shape(b)
    if path.endswith(".svelte"):
        return "7", "a `.svelte` document"
    if is_svelte(a):
        return "7", "a reference to a Svelte component or to the `svelte` package"
    if sa == "library" and sb == "library":
        return "1", "another library declaration"
    if sa == "dangling" and sb == "dangling":
        return "3", "another number of a local with no definition"
    if a is not None and b is not None and sa == sb and without_ordinals(a) == without_ordinals(b):
        return "3", "another `typeLiteral<N>:` or `<name><N>:` number"
    if sa == "dangling":
        return "2", "a reference to a local of another file"
    if path.endswith(JS):
        return "4", "a JavaScript document"
    if {sa, sb} == {"library", "none"}:
        return "1", "a library declaration that only one library has"
    if sa == "none" and sb == "dangling":
        return "5", "a declaration that the walk does not visit"
    na, nb = name_of(a, local_name), name_of(b, local_name)
    if na is not None and na == nb:
        return "5", "another declaration of the same name"
    if (a is None and nb == text) or (b is None and na == text):
        side = "only TypeScript 7" if a is None else "only TypeScript 6"
        return "5", f"a declaration that {side} resolves"
    return f"open: {sa} -> {sb}", ""


def items(differences):
    """The differences as items of one symbol pair. A key where only
    scip-typescript has a symbol and a key of the other role at the same
    range where only scip-tsrs has a symbol make one item: the same name with
    another role."""
    out = []
    for difference in differences:
        for a, b in pairs(difference):
            out.append({"path": difference["path"], "range": difference["range"], "role": difference["role"], "a": a, "b": b, "count": 1})
    alone = defaultdict(list)
    for item in out:
        if (item["a"] is None) != (item["b"] is None):
            alone[(item["path"], tuple(item["range"]))].append(item)
    for group in alone.values():
        only_a = [i for i in group if i["b"] is None]
        only_b = [i for i in group if i["a"] is None]
        for x, y in zip(only_a, only_b):
            if x["role"] != y["role"]:
                x["b"], x["count"], y["count"] = y["b"], 2, 0
    return [item for item in out if item["count"]]


def pairs(difference):
    """The (scip-typescript, scip-tsrs) symbol pairs of a differing key, as
    scip_diff counts them."""
    a, b = difference["reference"], difference["candidate"]
    n = min(len(a), len(b))
    return [(a[i], b[i]) for i in range(n)] + [(x, None) for x in a[n:]] + [(None, x) for x in b[n:]]


def parse_diff(path):
    """The counts of the output of scip_diff: all and by role."""
    counts = {}
    with open(path, encoding="utf-8") as file:
        lines = file.read().splitlines()
    head = re.match(
        r"reference: (\d+) documents, (\d+) occurrences; candidate: (\d+) documents, (\d+) occurrences",
        lines[0],
    )
    counts["documents"] = (int(head[1]), int(head[3]))
    counts["occurrences"] = (int(head[2]), int(head[4]))
    numbers = lambda line: [int(n) for n in re.findall(r"(?:same|different|missing|extra) (\d+)", line)]
    counts["all"] = numbers(lines[1])
    for line in lines[2:4]:
        role, rest = line.strip().split(":", 1)
        counts[role] = numbers(rest)
    return counts


def lint_kind(message):
    if "has a relationship to" in message and "couldn't find #2" in message:
        return "relationship target in a later document"
    if "no matching SymbolInformation" in message:
        return "local without a definition" if "for symbol local " in message else "global without information"
    if message.startswith("expected format 'local <simple-identifier>'"):
        return "local with a descriptor"
    if "found multiple relationships from 'local " in message:
        return "repeated relationship of a local"
    words = re.sub(r"'[^']*'|\S*/\S*", "…", message)
    return " ".join(words.split()[:6])


def parse_lint(path):
    """The messages of `scip lint`, one for each line, without the time of
    the log line."""
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8", errors="replace") as file:
        lines = [re.sub(r"^\d{4}/\d\d/\d\d \d\d:\d\d:\d\d ", "", line).strip() for line in file]
    return [line for line in lines if line]


def relationship_targets(messages):
    return {m.group(1) for m in (re.search(r"has a relationship to '(.*)' \(#2\)", line) for line in messages) if m}


def github_line(repo, sha, path, line):
    return f"[`{path}:{line + 1}`](https://github.com/{repo}/blob/{sha}/{path}#L{line + 1})"


@functools.lru_cache(maxsize=64)
def source_lines(name, sha, path):
    try:
        with open(os.path.join(checkouts, f"{name}-{sha}", path), encoding="utf-8", errors="replace") as file:
            return file.read().split("\n")
    except OSError:
        return []


def source_line(name, sha, path, line, strip=True):
    lines = source_lines(name, sha, path)
    text = lines[line] if 0 <= line < len(lines) else ""
    return text.strip() if strip else text


def range_text(name, sha, path, range_):
    """The source text of a one-line range (UTF-16 columns; exact for the
    ASCII lines of names)."""
    if len(range_) != 3:
        return ""
    return source_line(name, sha, path, range_[0], strip=False)[range_[1] : range_[2]]


def code(text):
    """Inline code that can hold a backtick."""
    return f"`` {text} ``" if "`" in text else f"`{text}`"


def short(symbol):
    if symbol is None:
        return "(none)"
    return code(symbol.removeprefix("scip-typescript npm "))


def main():
    metas = {}
    for meta_path in glob.glob(os.path.join(start, "runs", "*.meta.json")):
        base = meta_path[: -len(".meta.json")]
        run = load(meta_path)
        run.update(load(base + ".measure.json"))
        metas[(run["repo"], run["indexer"])] = run
    repos = []
    for (name, indexer), run in sorted(metas.items()):
        if (name, run["github"], run["commit"], run["args"]) not in repos:
            repos.append((name, run["github"], run["commit"], run["args"]))

    failed = []
    out = []
    out.append("## Occurrences\n")
    out.append(
        "Each row compares the occurrences by document, range and role (`scip_diff`). "
        "The share is of the occurrences of scip-typescript.\n"
    )
    out.append(
        "| Repository | Commit | Arguments | Documents (0.6.2 / scip-tsrs) | Role | Same | Different | Missing | Extra |"
    )
    out.append("| --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: |")
    lint_rows = []
    lint_total = Counter()
    classes = defaultdict(Counter)
    causes = defaultdict(Counter)
    examples = defaultdict(list)
    for name, repo, sha, args in repos:
        for indexer in ("scip-typescript", "scip-tsrs"):
            run = metas.get((name, indexer))
            if run is None or run["exitCode"] != 0:
                failed.append(f"{name} {indexer}")
        diff_path = os.path.join(start, "parity", f"{name}.diff.txt")
        if not os.path.exists(diff_path):
            continue
        counts = parse_diff(diff_path)
        commit = f"[`{sha[:9]}`](https://github.com/{repo}/tree/{sha})"
        documents = f"{counts['documents'][0]:,} / {counts['documents'][1]:,}"
        for role in ("all", "definition", "reference"):
            same, different, missing, extra = counts[role]
            total = same + different + missing
            pct = lambda n: f"{n:,} ({100 * n / max(total, 1):.2f}%)"
            first = role == "all"
            out.append(
                f"| {name if first else ''} | {commit if first else ''} | {('`' + args + '`') if first else ''} "
                f"| {documents if first else ''} | {role} | {pct(same)} | {pct(different)} | {pct(missing)} | {extra:,} |"
            )
        with open(os.path.join(start, "parity", f"{name}.differences.jsonl"), encoding="utf-8") as file:
            differences = [json.loads(line) for line in file]
        for item in items(differences):
            text = range_text(name, sha, item["path"], item["range"])
            local_name = functools.partial(range_text, name, sha, item["path"])
            cls, cause = classify(item, text, local_name)
            classes[cls][name] += item["count"]
            causes[cls][cause] += item["count"]
            # Up to 3 examples of a class (15 of an open class): first one of
            # each cause, then one of each repository.
            shown = examples[cls]
            new_cause = all(e[4] != cause for e in shown)
            new_repo = all(e[0] != name for e in shown)
            limit = 15 if cls.startswith("open") else 3
            if len(shown) < limit and (new_cause or (new_repo and len(causes[cls]) <= len(shown))):
                shown.append((name, repo, sha, item, cause))
        for indexer in ("scip-tsrs", "scip-typescript"):
            messages = parse_lint(os.path.join(start, "parity", f"{name}.{indexer}.lint.txt"))
            if messages is None:
                continue
            kinds = Counter(lint_kind(m) for m in messages)
            unresolved = 0
            if kinds["relationship target in a later document"]:
                index = os.path.join(start, "indexes", f"{name}.{indexer}.scip")
                defined = defined_symbols(index)
                unresolved = len(relationship_targets(messages) - defined)
            if indexer == "scip-tsrs":
                for kind, count in kinds.items():
                    if kind not in LINT_CLASSES:
                        lint_total[kind] += count
                if unresolved:
                    lint_total["relationship target with no information"] += unresolved
            lint_rows.append((name, indexer, kinds, unresolved))

    out.append("\n## scip lint\n")
    out.append(
        "`scip lint` of the pinned scip (`scip-cli.txt`) on the index of each indexer. Each cell is the "
        "number of messages of that kind. \"No target\" is the number of relationship targets that no "
        "document and no external symbol of the index has.\n"
    )
    kinds = sorted({kind for _, _, k, _ in lint_rows for kind in k})
    out.append("| Repository | Indexer | " + " | ".join(kinds) + " | No target |")
    out.append("| --- | --- | " + " | ".join("---:" for _ in kinds) + " | ---: |")
    for name, indexer, k, unresolved in lint_rows:
        out.append(f"| {name} | {indexer} | " + " | ".join(f"{k.get(kind, 0):,}" for kind in kinds) + f" | {unresolved:,} |")

    out.append("\nThe known lint classes:\n")
    for kind, cause in LINT_CLASSES.items():
        out.append(f"- **{kind}.** {cause}")

    out.append("\n## Classes of differences\n")
    out.append(
        "Each different, missing or extra occurrence has one class. The numbers are the classes of "
        "ADR-077, decision 3. An `open` class has no known cause.\n"
    )
    names = [r[0] for r in repos]
    out.append("| Class | " + " | ".join(names) + " | Total |")
    out.append("| --- | " + " | ".join("---:" for _ in names) + " | ---: |")
    for cls in sorted(classes, key=lambda c: (c.startswith("open"), c)):
        label = f"{cls}. {CLASSES[cls][0]}" if cls in CLASSES else cls
        out.append(
            f"| {label} | " + " | ".join(f"{classes[cls][n]:,}" for n in names) + f" | {sum(classes[cls].values()):,} |"
        )
    for cls in sorted(classes, key=lambda c: (c.startswith("open"), c)):
        title = f"{cls}. {CLASSES[cls][0]}" if cls in CLASSES else cls
        out.append(f"\n### {title}\n")
        if cls in CLASSES:
            out.append(CLASSES[cls][1] + "\n")
        for cause, count in causes[cls].most_common():
            if cause:
                out.append(f"- {cause}: {count:,}")
        out.append("")
        for name, repo, sha, item, _ in examples[cls]:
            line = item["range"][0]
            role = "definition" if item["role"] == 1 else "reference"
            if item["count"] == 2:
                role = "another role"
            out.append(f"- {name}, {github_line(repo, sha, item['path'], line)} ({role}): {code(source_line(name, sha, item['path'], line)[:160])}")
            out.append(f"  - 0.6.2: {short(item['a'])}")
            out.append(f"  - scip-tsrs: {short(item['b'])}")

    open_count = sum(sum(c.values()) for cls, c in classes.items() if cls.startswith("open"))
    out.append("\n## Result\n")
    out.append(f"- Failed runs: {', '.join(failed) if failed else 'none'}.")
    out.append(f"- Differences with an open class: {open_count:,}.")
    out.append(
        "- scip lint errors of scip-tsrs that are not a known lint class: "
        + (", ".join(f"{k} {v:,}" for k, v in lint_total.items()) if lint_total else "none")
        + "."
    )
    print("\n".join(out))
    return 1 if failed or open_count or lint_total else 0


if __name__ == "__main__":
    sys.exit(main())
