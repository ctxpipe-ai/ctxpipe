"""The cross-references of GitLab Markdown (CTX-1912).

GitLab writes a link to another record in several forms: a short reference in
the same project (`#123`, `!45`, `&6`), a reference with a project or group path
(`gitlab-org/gitaly#123`, `omnibus-gitlab!45`, `gitlab-org&6`), and a URL of
gitlab.com or of the handbook. `refs(text, home)` finds each one outside code
and resolves it to a full key, so the twin can count the forms and rewrite each
one to the form of the target system.

A key is a tuple: (kind, path, number). The kind is `issue` (issues and work
items share one number space in a project), `mr`, `epic` (a group work item), or
`handbook` (path = the page path, number = None).
"""

import re

# Code spans and fenced blocks: GitLab does not render a reference there.
CODE = re.compile(r"```.*?```|~~~.*?~~~|`[^`\n]*`", re.S)

# A path segment of gitlab.com: letters, digits, `_`, `-` and `.`.
SEGMENT = r"[A-Za-z0-9_][A-Za-z0-9_.\-]*"
PATH = rf"{SEGMENT}(?:/{SEGMENT})*"

# Older links leave out the `/-/` (`gitlab.com/gitlab-org/gitaly/issues/1`).
URL = re.compile(
    rf"https?://gitlab\.com/(?P<groups>groups/)?(?P<path>{PATH})/(?:-/)?"
    r"(?P<type>issues|merge_requests|work_items|epics)/(?P<number>\d+)"
)
HANDBOOK = re.compile(
    r"https?://(?:handbook\.gitlab\.com|about\.gitlab\.com)/handbook/(?P<page>[A-Za-z0-9_\-/.]*[A-Za-z0-9_\-])/?(?:#[\w\-]*)?"
)
# A short or full reference. Before it: no word, path or URL character, so that
# a URL, an anchor `#note_1` or a color `#fff` does not match.
REFERENCE = re.compile(
    rf"(?<![\w/&!#.\-:])(?P<path>{PATH})?(?P<sigil>[#!&])(?P<number>\d+)\b(?!\.\d)"
)
SIGILS = {"#": "issue", "!": "mr", "&": "epic"}
# A top-level group: `gitlab-org#1` names a work item of the group (an epic).
GROUPS = {"gitlab-org", "gitlab-com"}
URL_TYPES = {"issues": "issue", "work_items": "issue", "merge_requests": "mr", "epics": "epic"}


def group_of(project):
    return project.rsplit("/", 1)[0] if "/" in project else project


def resolve(path, home, sigil, in_group):
    """The full path of a reference written in `home`, a project or a group."""
    if not path:
        return group_of(home) if sigil == "&" and not in_group else home
    if "/" not in path and sigil != "&" and not in_group:
        # `project#1` names a project in the namespace of the home project.
        return f"{group_of(home)}/{path}"
    return path


def strip_code(text):
    return CODE.sub(lambda match: " " * len(match.group(0)), text or "")


def refs(text, home, in_group=False):
    """Each reference of `text`, written in `home`: (form, key, start, end).

    `in_group` is true when `home` is a group (the text of an epic).

    The form names how it was written: `url`, `handbook`, `short` (`#1`),
    `project` (`gitaly#1`) or `full` (`gitlab-org/gitaly#1`).
    """
    plain = strip_code(text)
    found = []
    taken = []
    for match in URL.finditer(plain):
        # A work item of a group (`/groups/…/-/work_items/N`) is an epic.
        kind = "epic" if match["groups"] else URL_TYPES[match["type"]]
        found.append(("url", (kind, match["path"], int(match["number"])), match.start(), match.end()))
        taken.append((match.start(), match.end()))
    for match in HANDBOOK.finditer(plain):
        found.append(("handbook", ("handbook", match["page"].rstrip("/"), None), match.start(), match.end()))
        taken.append((match.start(), match.end()))
    for match in REFERENCE.finditer(plain):
        if any(start <= match.start() < end for start, end in taken):
            continue
        sigil, path = match["sigil"], match["path"]
        form = "short" if not path else ("full" if "/" in path else "project")
        if sigil == "&" and path and "/" not in path:
            form = "full"  # `gitlab-org&1` names a top-level group
        if sigil == "#" and path in GROUPS:
            key = ("epic", path, int(match["number"]))
            form = "full"
        else:
            key = (SIGILS[sigil], resolve(path, home, sigil, in_group), int(match["number"]))
        found.append((form, key, match.start(), match.end()))
    return sorted(found, key=lambda item: item[2])
