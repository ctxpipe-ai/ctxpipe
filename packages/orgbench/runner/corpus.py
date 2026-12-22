"""Build the B1+ corpus of a twin as plain files (OrgBench phase 1, CTX-1664).

The corpus holds the repositories of the twin at their pinned SHAs and the
Markdown of the frozen context repo (issues, pull requests, chat), with no git
history. A scale size pads the repositories with distractor repositories of
other public orgs (distractors.json), or keeps only the first repositories of
the plan. See RUNNER.md.

  python corpus.py --twin zulip-v2 [--repos N]   prints the folder to mount
"""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path

BENCH = Path(__file__).resolve().parent
CACHE = Path.home() / ".cache" / "ctxpipe-bench" / "corpus"
# The twins of the orgs of users (org.py): one folder for each, out of the repository.
ORGS = Path.home() / ".cache" / "ctxpipe-bench" / "orgs"


def load_twin(name):
    """The config of a twin: of arms.json, else of the folder of a user org (`twin.json`, which org.py writes)."""
    twins = json.loads((BENCH / "arms.json").read_text())["twins"]
    if name in twins:
        return twins[name]
    path = ORGS / name / "twin.json"
    if not path.is_file():
        raise SystemExit(f"no twin {name}: arms.json has none, and there is no {path}")
    return json.loads(path.read_text())


def local_bare(source, sha):
    """The bare repo of `source` in the bench stack (`stack.sh up`), when it has `sha`, else None."""
    bare = Path.home() / ".cache" / "ctxpipe-bench" / "stack" / "git" / f"{source.split('/')[-1]}.git"
    found = subprocess.run(["git", "-C", str(bare), "cat-file", "-e", f"{sha}^{{commit}}"], capture_output=True)
    return bare if bare.is_dir() and found.returncode == 0 else None


def fetch(source, sha, context=False, url=None):
    """The tree of one repository at one commit, fetched one time, with no .git.

    The context repo (`context`) comes from the bare repo of the bench stack when
    that repo has the commit, as stack.sh reads it; else from GitHub. `url`:
    the clone URL of a repository that is not on GitHub.
    """
    dest = CACHE / "trees" / f"{source.replace('/', '__')}@{sha}"
    if dest.is_dir():
        return dest
    tmp = dest.with_name(dest.name + ".tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    # Git asks the gh login only when GitHub wants a credential: for a private
    # context repo, and for a private repository of a user org.
    bare = local_bare(source, sha) if context else None
    git = ["git", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "-C", str(tmp)]
    subprocess.run(["git", "init", "-q", str(tmp)], check=True)
    url = f"file://{bare}" if bare else url or f"https://github.com/{source}.git"
    subprocess.run([*git, "fetch", "-q", "--depth", "1", url, sha], check=True)
    subprocess.run([*git, "-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"], check=True)
    shutil.rmtree(tmp / ".git")
    tmp.rename(dest)
    return dest


def link_tree(source, target):
    """Copy a tree as hard links: a view costs no space."""
    for root, dirs, files in os.walk(source):
        out = target / Path(root).relative_to(source)
        out.mkdir(parents=True, exist_ok=True)
        for name in files:
            src = Path(root) / name
            if src.is_symlink():
                # Keep a link as a link; a link that points out of the corpus reads nothing in the container.
                (out / name).symlink_to(os.readlink(src))
            else:
                os.link(src, out / name)


def plan_repositories(twin):
    plan = json.loads((BENCH / twin["plan"]).read_text())
    return [r for corpus in plan["corpora"] for r in corpus["repositories"]]


def snapshot(twin, size=None):
    """The exact content of the corpus at this size: each repository as `source@sha`, and the context repo."""
    repos = plan_repositories(twin)
    if size is not None and size < len(repos):
        repos = repos[:size]
    elif size is not None and size > len(repos):
        distractors = json.loads((BENCH / "distractors.json").read_text())["repositories"]
        if size - len(repos) > len(distractors):
            raise SystemExit(f"distractors.json has {len(distractors)} repositories, the size needs {size - len(repos)}")
        repos = repos + distractors[: size - len(repos)]
    context = twin["context"]
    return {"repositories": [f"{r['source']}@{r['sha']}" for r in repos], "context": f"{context['repo']}@{context['sha']}:{','.join(context['paths'])}"}


def view_of(twin, size=None):
    """The corpus folder of the twin at this size, and its snapshot.

    The folder name holds a hash of the snapshot, so a changed pin gives a new folder.
    """
    content = snapshot(twin, size)
    digest = hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()[:16]
    return CACHE / "views" / f"r{len(content['repositories'])}-{digest}", content


def clone_urls(twin):
    """{owner/name: clone URL} of the repositories of a translated twin that
    are not on GitHub: its store keeps them (repos.json, field `gitlab`)."""
    urls = {}
    repos_json = Path(twin.get("store", "")).expanduser() / "repos.json"
    if twin.get("store") and repos_json.exists():
        for repo in json.loads(repos_json.read_text()):
            if repo.get("gitlab"):
                urls[repo["fullName"]] = repo["gitlab"]
    return urls


def build(twin, size=None):
    """The corpus folder of the twin at this size; build it when it is missing."""
    view, content = view_of(twin, size)
    if view.is_dir():
        return view
    repos = [dict(zip(("source", "sha"), ref.split("@"))) for ref in content["repositories"]]
    tmp = view.with_name(view.name + ".tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    names = [r["source"].split("/")[1] for r in repos]
    if len(set(names)) != len(names):
        raise SystemExit("two repositories have the same name")
    urls = clone_urls(twin)
    for repo, name in zip(repos, names):
        print(f"repo {repo['source']}@{repo['sha'][:8]}", flush=True)
        link_tree(fetch(repo["source"], repo["sha"], url=urls.get(repo["source"])), tmp / "repos" / name)
    context = twin["context"]
    tree = fetch(context["repo"], context["sha"], context=True)
    for part in context["paths"]:
        link_tree(tree / part, tmp / part)
    tmp.rename(view)
    return view


def records_view(twin, view, build=True):
    """The records roots of the twin for the records arms (RUNNER.md, "The records arms"); `build` makes them once.

    - `<repo>`: each repository of the plan at its pin (the repositories of the view).
    - `PR/<repo>/<number>.md`: each pull request that is closed at T (merged
      or not), with its title and its description only, from the context
      repo at the SHA of B1+.
    - `chat`: the chat threads of the view.
    - `workspace`: the context repo at the commit that the bench Workspace
      serves (`workspaceSha` of the twin). The server of a trial shows this
      root only in the arms with `ws`.
    """
    import source_twin

    context = twin["context"]
    workspace = twin.get("workspaceSha", context["sha"])
    # The name holds the workspace commit and the code that builds the roots: a change of either builds them again.
    code = hashlib.sha256(b"".join((BENCH / name).read_bytes() for name in ("corpus.py", "source_twin.py", "twin-frontmatter.ts"))).hexdigest()[:8]
    out = CACHE / "records" / f"{view.name}-{workspace[:12]}-{code}"
    if out.is_dir() or not build:
        return out
    repos = sorted(p.name for p in (view / "repos").iterdir())
    if clash := {"PR", "chat", "workspace"} & set(repos):
        raise SystemExit(f"a repository has the name of a records root: {sorted(clash)}")
    tmp = out.with_name(out.name + ".tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    for name in repos:
        link_tree(view / "repos" / name, tmp / name)
    link_tree(view / "chat", tmp / "chat")
    link_tree(fetch(context["repo"], workspace, context=True), tmp / "workspace")
    metas = json.loads(twin_frontmatter(view).read_text())
    for file in sorted((view / "github" / "pulls").rglob("*.md")):
        path = str(file.relative_to(view))
        record = source_twin.parse_github(path, file.read_text(errors="replace"), metas.get(path) or {})
        if not record or record["kind"] != "pull" or record["meta"].get("state") == "open":
            continue
        target = tmp / "PR" / record["repo"] / f"{record['number']}.md"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(f"# {record['title']}\n" + (f"\n{record['body']}\n" if record["body"] else ""))
    tmp.rename(out)
    return out


def twin_frontmatter(view, build=True):
    """The frontmatter of each Markdown file of the view as JSON, for the source twin; `build` makes it once.

    It lies beside the views, not in one, so that no arm sees it. The twin
    reads it with the `json` module (twin-frontmatter.ts parses the YAML).
    """
    out = CACHE / "twin" / f"{view.name}-frontmatter.json"
    if out.is_file() or not build:
        return out
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    subprocess.run(["node", str(BENCH / "twin-frontmatter.ts"), str(view), str(tmp)], check=True)
    tmp.rename(out)
    return out


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--twin", default="zulip-v2")
    parser.add_argument("--repos", type=int, help="the count of repositories (default: the repositories of the plan)")
    args = parser.parse_args()
    print(build(load_twin(args.twin), args.repos))
