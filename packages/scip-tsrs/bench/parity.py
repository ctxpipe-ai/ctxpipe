"""Writes the parity report of PARITY.md from the files of `run.sh --parity`.

Usage: parity.py <folder of the start> <checkouts folder> <baseline.tsv>
(Markdown on stdout)

The folder of the start has:
  runs/<id>.meta.json, <id>.measure.json, <id>.counts.json   (as for report.py)
  indexes/<repo>.<indexer>.scip
  parity/<repo>.diff.txt             the output of scip_diff
  parity/<repo>.differences.jsonl    each differing key (scip_diff --differences)
  parity/<repo>.<indexer>.lint.txt   the output of `scip lint`

The checkouts folder has <repo>-<commit>/, the source text of the rules and
the examples.

Each different, missing or extra occurrence gets a class: a known difference
of ADR-077, decision 3, with its cause, or an open class (`open: ...`), which
is a bug until a cause is known. The rules of `classify` give the class from
evidence in the source text and the symbols. A different occurrence counts
once (one symbol of each index at the same key).

baseline.tsv has the count and the digest of the differences of each
repository, class and cause of the last reviewed report. Other differences
than those of the baseline fail, also in a known class and with the same
count, so that a new difference shows.

It exits 1 when a run of an indexer failed, when a difference has an open
class, when the differences of a class and cause are not those of the
baseline, or when `scip lint` reports an error on the scip-tsrs index that is
not a known lint class.
"""

import functools
import glob
import hashlib
import json
import mmap
import os
import re
import sys
from collections import Counter, defaultdict

from count import fields

# The classes of ADR-077, decision 3, and their causes, as the report states
# them. scip-tsrs writes a warning for class 6 (compiler options); the logs
# of the runs show it.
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
        "TypeScript 7 binds CommonJS `require`, `exports`, prototype members, and members "
        "with a JSDoc type in JavaScript files differently from TypeScript 6.",
    ),
    "5": (
        "Checker answers",
        "TypeScript 7 selects another declaration than TypeScript 6 for the same name, "
        "or only one of them resolves the name.",
    ),
    "7": ("Svelte", "scip-tsrs does not index `.svelte` files (decision 6)."),
}

# The `scip lint` messages that are not a defect of the index of scip-tsrs.
# A kind in `NOT_ABOVE_REFERENCE` is known only when the scip-tsrs index has
# at most as many messages of it as the scip-typescript index.
LINT_CLASSES = {
    "relationship target in a later document": (
        "`scip lint` 0.10.0 reads the documents in a random order (a Go map) and checks the "
        "relationships of each document before it reads the next one. Thus the count changes "
        "from run to run. The harness checks each target against the symbol information of "
        'the whole index ("No target").'
    ),
    "local without a definition": (
        "A reference to a local symbol that has no definition in its document (classes 2, 3 and 5). "
        "Each index writes the `SymbolInformation` of a local at its definition. Known only when "
        "scip-tsrs has at most as many as scip-typescript."
    ),
    "local with a descriptor": (
        "scip-typescript 0.6.2 writes `` local <N>`<constructor>`(). `` for the constructor of a class "
        "that is a local. scip-tsrs writes the same symbol (decision 3). The message does not name "
        "the symbol, so this kind is known only when scip-tsrs has at most as many as scip-typescript."
    ),
    "repeated relationship of a local": (
        "`scip lint` keys the relationships by the symbol string in the whole index, but a local "
        "symbol belongs to its document. Two documents that each have a `local <N>` with a "
        "relationship to the same symbol give this warning. scip-tsrs writes more relationships "
        "of locals (decision 9), so it has more of these warnings. The lint counts a relationship "
        "only when it found its target, so this count also changes from run to run."
    ),
}
NOT_ABOVE_REFERENCE = {"local without a definition", "local with a descriptor"}


def load(path):
    with open(path, encoding="utf-8") as file:
        return json.load(file)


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
    if symbol.startswith("scip-typescript npm typescript 6.0.3 lib/"):
        return "library"
    return "global"


def without_ordinals(symbol):
    """The symbol without the numbers of the counter-based descriptors
    (`typeLiteral<N>:`, `<name><N>:`)."""
    return re.sub(r"\d+:", ":", symbol)


def is_javascript(path):
    return path.endswith((".js", ".cjs", ".mjs", ".jsx"))


def name_of(symbol, source):
    """The name of a symbol: for a global symbol, the name of its last
    descriptor without the number of a counter-based descriptor
    (`durationsByPath0:` is `durationsByPath`); for a local with a definition,
    the source text of its definition range; else None."""
    kind = shape(symbol)
    if kind == "local":
        return source.range_text(json.loads(symbol.removeprefix("local@")))
    if kind in ("none", "dangling"):
        return None
    descriptors = symbol.split(" ", 4)[-1]
    tokens = re.findall(r"`(?:[^`]|``)*`|[^`/#.:()\[\] ]+", descriptors)
    if not tokens:
        return None
    name = tokens[-1].strip("`")
    if name == "<constructor>" and len(tokens) > 1:
        # `C#<constructor>().` is the constructor of class `C` (`new C()`).
        name = tokens[-2].strip("`")
    name = name.removeprefix("<get>").removeprefix("<set>")
    return re.sub(r"\d+$", "", name) if descriptors.endswith(":") else name


def is_module_symbol(symbol, module):
    """The symbol of the file `module` (`` `a.js`/ ``), which `require` of
    that module gives."""
    return shape(symbol) == "global" and symbol.endswith(f"`{module}`/")


def is_svelte(symbol):
    """A symbol of a `.svelte` file, or of the `svelte` package that
    scip-typescript 0.6.2 loads for a project with Svelte files."""
    return symbol is not None and (".svelte`/" in symbol or symbol.startswith("scip-typescript npm svelte "))


def require_names(text):
    """The names that `const x = require("m")` or `const { a, b: c } =
    require("m")` binds in a source text, with the file name of each module
    (`m.js`)."""
    names = {}
    pattern = r"""(?:const|let|var)\s*(\{[^}]*\}|[\w$]+)\s*=\s*require\s*\(\s*["'`]([^"'`]+)["'`]"""
    for match in re.finditer(pattern, text):
        module = match.group(2).rstrip("/").rsplit("/", 1)[-1]
        module = module if module.endswith((".js", ".cjs", ".mjs", ".json")) else module + ".js"
        binding = match.group(1)
        parts = binding.strip("{}").split(",") if binding.startswith("{") else [binding]
        for part in parts:
            part = part.strip().lstrip(".")
            if part:
                names[part.split(":")[-1].split("=")[0].strip()] = module
    return names


class Source:
    """The source text of one document, for the rules and the examples."""

    def __init__(self, lines):
        self.lines = lines

    def line(self, number):
        return self.lines[number] if 0 <= number < len(self.lines) else ""

    def range_text(self, range_):
        """The text of a one-line range (UTF-16 columns; exact for the ASCII
        lines of names)."""
        if len(range_) != 3:
            return ""
        return self.line(range_[0])[range_[1] : range_[2]]

    @functools.cached_property
    def require_names(self):
        return require_names("\n".join(self.lines))


def javascript_cause(item, source):
    """The cause of class 4 for a difference in a JavaScript document, or
    None when no rule shows one. For a prototype member, a member access and
    a property of a destructuring, each symbol of the two indexes must be for
    the name at the range, or be no symbol or a local with no definition. The
    other causes state their own evidence."""
    text = source.range_text(item["range"])
    line = source.line(item["range"][0])
    first = item["range"][1]
    name = text.strip("'\"`")
    symbols = [s for s in (item["typescript"], item["tsrs"]) if s is not None]
    if text[:1] in "'\"`" and "require(" in line:
        # The symbol of a module is its file, not the module string.
        return "the module string of `require`"
    if text in ("exports", "module"):
        # The symbol is the module or the value of an export.
        return "CommonJS `exports` or `module`"
    module = source.require_names.get(text)
    # TypeScript 7 binds the local of the `require` destructuring. Then the
    # symbol of 0.6.2 can be a declaration of any module that the required
    # module exports (`require("./syntax").parser`).
    binds_local = shape(item["tsrs"]) == "local" and name_of(item["tsrs"], source) == name
    if module and all(
        # The name, the module, or (in 0.6.2) a declaration in the file of
        # the module, for example `module.exports = getter`.
        name_of(s, source) in (None, name) or is_module_symbol(s, module) or f"`{module}`/" in s or binds_local
        for s in symbols
    ):
        return "a name that `require` binds"
    if line[:first].endswith("exports."):
        # The name of `module.exports.name = value`: 0.6.2 gives the value,
        # TypeScript 7 the property that the assignment declares.
        return "a CommonJS export assignment"
    if any(name_of(s, source) not in (None, name) for s in symbols):
        return None
    # The occurrence is the member: `X.prototype.name = ...`, or the name
    # argument of `Object.defineProperty(X.prototype, "name", ...)`, also with
    # the arguments on lines of their own.
    before = line[:first].rstrip()
    previous = source.line(item["range"][0] - 1).rstrip()
    if (
        line[:first].endswith(".prototype.")
        or before.endswith(".prototype,")
        or (not before and previous.endswith(".prototype,"))
    ):
        return "a prototype member"
    if first > 0 and line[first - 1] == ".":
        return "a member access"
    if re.search(r"\{[^{}]*\b" + re.escape(text) + r"\b[^{}]*\}\s*=", line):
        return "a property of a destructuring"
    return None


def classify(item, source):
    """The class and the cause of one difference. `item` has the path, the
    range, the role, the symbol of scip-typescript (`typescript`) and the
    symbol of scip-tsrs (`tsrs`); None is no symbol. `source` is the source
    text of the document."""
    path, ts, tsrs = item["path"], item["typescript"], item["tsrs"]
    ts_shape, tsrs_shape = shape(ts), shape(tsrs)
    text = source.range_text(item["range"])
    if path.endswith(".svelte"):
        return "7", "a `.svelte` document"
    if is_svelte(ts):
        return "7", "a reference to a Svelte component or to the `svelte` package"
    if ts_shape == "library" and tsrs_shape == "library":
        return "1", "another library declaration"
    if ts_shape == "dangling" and tsrs_shape == "dangling":
        return "3", "another number of a local with no definition"
    if ts is not None and tsrs is not None and ts_shape == tsrs_shape and without_ordinals(ts) == without_ordinals(tsrs):
        return "3", "another `typeLiteral<N>:` or `<name><N>:` number"
    if ts_shape == "dangling" and item["role"] == 0:
        return "2", "a reference to a local of another file"
    if item["role"] == 1 and (ts is None or tsrs is None):
        # A definition that only one index has. Only the prototype members
        # of JavaScript (decision 3) are known.
        if is_javascript(path) and javascript_cause(item, source) == "a prototype member":
            return "4", "a prototype member"
        return f"open: {ts_shape} -> {tsrs_shape}", ""
    if is_javascript(path):
        cause = javascript_cause(item, source)
        if cause:
            return "4", cause
    if {ts_shape, tsrs_shape} == {"library", "none"} and not is_javascript(path):
        return "1", "a library declaration that only one library has"
    if ts_shape == "none" and tsrs_shape == "dangling":
        # For example a named group of a regular expression
        # (`match.groups.name`).
        return "5", "a declaration that the walk does not visit"
    ts_name, tsrs_name = name_of(ts, source), name_of(tsrs, source)
    if ts_name is not None and ts_name == tsrs_name:
        return "5", "another declaration of the same name"
    if (ts is None and tsrs_name == text) or (tsrs is None and ts_name == text):
        side = "only TypeScript 7" if ts is None else "only TypeScript 6"
        return "5", f"a declaration that {side} resolves"
    return f"open: {ts_shape} -> {tsrs_shape}", ""


def pairs(difference):
    """The (scip-typescript, scip-tsrs) symbol pairs of a differing key, as
    scip_diff counts them."""
    a, b = difference["reference"], difference["candidate"]
    n = min(len(a), len(b))
    return [(a[i], b[i]) for i in range(n)] + [(x, None) for x in a[n:]] + [(None, x) for x in b[n:]]


def items(differences):
    """The differences as items of one symbol pair. A key where only
    scip-typescript has a symbol and a key of the other role at the same
    range where only scip-tsrs has a symbol make one item: the same name with
    another role."""
    out = []
    for difference in differences:
        for typescript, tsrs in pairs(difference):
            out.append(
                {
                    "path": difference["path"],
                    "range": difference["range"],
                    "role": difference["role"],
                    "typescript": typescript,
                    "tsrs": tsrs,
                    "count": 1,
                }
            )
    alone = defaultdict(list)
    for item in out:
        if (item["typescript"] is None) != (item["tsrs"] is None):
            alone[(item["path"], tuple(item["range"]))].append(item)
    for group in alone.values():
        only_typescript = [i for i in group if i["tsrs"] is None]
        only_tsrs = [i for i in group if i["typescript"] is None]
        for x, y in zip(only_typescript, only_tsrs):
            if x["role"] != y["role"]:
                x["tsrs"], x["count"], y["count"] = y["tsrs"], 2, 0
    return [item for item in out if item["count"]]


def read_tsv(path):
    """The rows of a tab-separated file without its comment lines."""
    with open(path, encoding="utf-8") as file:
        return [line.rstrip("\n").split("\t") for line in file if line.strip() and not line.startswith("#")]


def digest(entries):
    """A short digest of the differences of one class and cause. It leaves out
    the version of svelte in a symbol: the pinned tanstack-query has no fixed
    svelte version, so each svelte release would give other digests."""
    lines = sorted(json.dumps([e["path"], e["range"], e["role"], e["typescript"], e["tsrs"]]) for e in entries)
    text = re.sub(r"\bnpm svelte \S+", "npm svelte *", "\n".join(lines))
    return hashlib.sha256(text.encode()).hexdigest()[:12]


def baseline_changes(current, baseline):
    """The (repo, class, cause, count, baseline count) rows where the
    differences are not those of the baseline. `current` and `baseline` map
    (repo, class, cause) to (count, digest)."""
    changes = []
    for key in sorted(set(current) | set(baseline)):
        count, mark = current.get(key, (0, ""))
        base, base_mark = baseline.get(key, (0, ""))
        if (count, mark) != (base, base_mark) and (count or base):
            changes.append((*key, count, base))
    return changes


def unknown_lint(kinds, reference_kinds, unresolved):
    """The lint kinds of the scip-tsrs index that are not known, with their
    counts. `reference_kinds` are the counts of the scip-typescript index."""
    unknown = {}
    for kind, count in kinds.items():
        if kind not in LINT_CLASSES:
            unknown[kind] = count
        elif kind in NOT_ABOVE_REFERENCE and count > reference_kinds.get(kind, 0):
            unknown[f"{kind} above scip-typescript"] = count
    if unresolved:
        unknown["relationship target with no information"] = unresolved
    return unknown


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

    def numbers(line):
        return [int(n) for n in re.findall(r"(?:same|different|missing|extra) (\d+)", line)]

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


def lint_completed(exit_path, messages):
    """True when `scip lint` ended normally: exit 0, or exit 1 with the
    messages of the problems that it found."""
    try:
        with open(exit_path, encoding="utf-8") as file:
            status = int(file.read().strip())
    except (OSError, ValueError):
        return False
    return status == 0 or (status == 1 and bool(messages))


def relationship_targets(messages):
    found = (re.search(r"has a relationship to '(.*)' \(#2\)", line) for line in messages)
    return {match.group(1) for match in found if match}


def github_line(repo, sha, path, line):
    return f"[`{path}:{line + 1}`](https://github.com/{repo}/blob/{sha}/{path}#L{line + 1})"


@functools.lru_cache(maxsize=64)
def source_lines(checkouts, name, sha, path):
    try:
        with open(os.path.join(checkouts, f"{name}-{sha}", path), encoding="utf-8", errors="replace") as file:
            return file.read().split("\n")
    except OSError:
        return []


def code(text):
    """Inline code that can hold a backtick."""
    return f"`` {text} ``" if "`" in text else f"`{text}`"


def short(symbol):
    if symbol is None:
        return "(none)"
    return code(symbol.removeprefix("scip-typescript npm "))


def main(start, checkouts, baseline_path):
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
    baseline = {(repo, cls, cause): (int(count), mark) for repo, cls, cause, count, mark in read_tsv(baseline_path)}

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
    lint_unknown = Counter()
    classes = defaultdict(Counter)
    causes = defaultdict(Counter)
    entries_by_cause = defaultdict(list)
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

            def share(n):
                return f"{n:,} ({100 * n / max(total, 1):.2f}%)"

            first = role == "all"
            out.append(
                f"| {name if first else ''} | {commit if first else ''} | {('`' + args + '`') if first else ''} "
                f"| {documents if first else ''} | {role} | {share(same)} | {share(different)} | {share(missing)} | {extra:,} |"
            )
        with open(os.path.join(start, "parity", f"{name}.differences.jsonl"), encoding="utf-8") as file:
            differences = [json.loads(line) for line in file]
        sources = {}
        for item in items(differences):
            source = sources.get(item["path"])
            if source is None:
                source = sources[item["path"]] = Source(source_lines(checkouts, name, sha, item["path"]))
            cls, cause = classify(item, source)
            classes[cls][name] += item["count"]
            causes[cls][cause] += item["count"]
            entries_by_cause[(name, cls, cause)].append(item)
            # Up to 3 examples of a class (15 of an open class): first one of
            # each cause, then one of each repository.
            shown = examples[cls]
            new_cause = all(e[4] != cause for e in shown)
            new_repo = all(e[0] != name for e in shown)
            limit = 15 if cls.startswith("open") else 3
            if len(shown) < limit and (new_cause or (new_repo and len(causes[cls]) <= len(shown))):
                shown.append((name, repo, sha, item, cause))
        kinds_of = {}
        for indexer in ("scip-tsrs", "scip-typescript"):
            messages = parse_lint(os.path.join(start, "parity", f"{name}.{indexer}.lint.txt"))
            if messages is None:
                continue
            if not lint_completed(os.path.join(start, "parity", f"{name}.{indexer}.lint.exit"), messages):
                failed.append(f"{name} scip lint of {indexer}")
                continue
            kinds = Counter(lint_kind(m) for m in messages)
            unresolved = 0
            if kinds["relationship target in a later document"]:
                index = os.path.join(start, "indexes", f"{name}.{indexer}.scip")
                unresolved = len(relationship_targets(messages) - defined_symbols(index))
            kinds_of[indexer] = (kinds, unresolved)
            lint_rows.append((name, indexer, kinds, unresolved))
        if "scip-tsrs" in kinds_of:
            kinds, unresolved = kinds_of["scip-tsrs"]
            reference_kinds = kinds_of.get("scip-typescript", (Counter(), 0))[0]
            lint_unknown.update(unknown_lint(kinds, reference_kinds, unresolved))

    out.append("\n## scip lint\n")
    out.append(
        "`scip lint` of the pinned scip (`scip-cli.txt`) on the index of each indexer. Each cell is the "
        'number of messages of that kind. "No target" is the number of relationship targets that no '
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
    order = sorted(classes, key=lambda c: (c.startswith("open"), c))
    out.append("| Class | " + " | ".join(names) + " | Total |")
    out.append("| --- | " + " | ".join("---:" for _ in names) + " | ---: |")
    for cls in order:
        label = f"{cls}. {CLASSES[cls][0]}" if cls in CLASSES else cls
        out.append(
            f"| {label} | " + " | ".join(f"{classes[cls][n]:,}" for n in names) + f" | {sum(classes[cls].values()):,} |"
        )
    for cls in order:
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
            text = source_lines(checkouts, name, sha, item["path"])
            text = text[line].strip()[:160] if line < len(text) else ""
            out.append(f"- {name}, {github_line(repo, sha, item['path'], line)} ({role}): {code(text)}")
            out.append(f"  - 0.6.2: {short(item['typescript'])}")
            out.append(f"  - scip-tsrs: {short(item['tsrs'])}")

    open_count = sum(sum(c.values()) for cls, c in classes.items() if cls.startswith("open"))
    known = {
        key: (sum(e["count"] for e in entries), digest(entries))
        for key, entries in entries_by_cause.items()
        if not key[1].startswith("open")
    }
    changes = baseline_changes(known, {k: v for k, v in baseline.items() if k[0] in names})
    out.append("\n## Result\n")
    out.append(f"- Failed runs: {', '.join(failed) if failed else 'none'}.")
    out.append(f"- Differences with an open class: {open_count:,}.")
    out.append(
        "- Differences that are not those of the baseline (`bench/parity-baseline.tsv`): "
        + ("; ".join(f"{r} class {c}, {cause}: {n:,} (baseline {b:,})" for r, c, cause, n, b in changes) or "none")
        + "."
    )
    out.append(
        "- scip lint errors of scip-tsrs that are not a known lint class: "
        + (", ".join(f"{k} {v:,}" for k, v in lint_unknown.items()) if lint_unknown else "none")
        + "."
    )
    out.append("\nThe counts of this run, as rows of `bench/parity-baseline.tsv`:\n")
    out.append("```tsv")
    for (repo, cls, cause), (count, mark) in sorted(known.items()):
        out.append(f"{repo}\t{cls}\t{cause}\t{count}\t{mark}")
    out.append("```")
    print("\n".join(out))
    return 1 if failed or open_count or changes or lint_unknown else 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:4]))
