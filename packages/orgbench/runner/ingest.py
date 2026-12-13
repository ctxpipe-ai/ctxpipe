"""Put the published records of a twin into the bench stack, for the arm ctx.

  orgbench ingest flink-v1                 make the git repository, and show the cost
  orgbench ingest flink-v1 --cap-usd 5     also ingest it, and spend at most $5

`orgbench fetch` gives the context tree of a twin as files, and the stack
ingests a git repository. This step makes that repository: the records of the
archive, and the pinned repositories of the plan (`sources/`). Its one commit
has a fixed author and date, so each host gets the same SHA, `publicSha` of
arms.json. The commit of the receipts has another SHA, because the archives
have a marker in place of each key value (DATASET.md).
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys

import corpus
from data import TWINS, targets
from org import STACK_STATE, build_codesearch, commit_context, ingest_left, say, stack, stack_lock


def source_files(twin, t):
    """The files of the context repository that are not records: its format, and one file for each pinned repository."""
    urls = corpus.clone_urls(twin)
    files = {".ctxpipe/workspace.yaml": "# ctxpipe Workspace format. ctxpipe changes this file only in an upgrade pull request.\nformat: 3\n"}
    for repo in corpus.plan_repositories(twin):
        url = urls.get(repo["source"], f"https://github.com/{repo['source']}").removesuffix(".git")
        host, path = url.removeprefix("https://").split("/", 1)
        files[f"sources/git/{host}/{re.sub('[^a-z0-9]+', '-', path.lower())}.md"] = (
            f"---\nprovider: git\nurl: {url}\ncommit: {repo['sha']}\n---\nThe public repository {repo['source']} at {repo['sha']}, its last commit up to {t}.\n"
        )
    return files


def make_remote(name, twin, tree):
    """The git repository of the twin in the git folder of the stack. One that exists stays as it is."""
    remote = STACK_STATE / "git" / f"{twin['context']['repo'].split('/')[-1]}.git"
    if remote.exists():
        commits = (twin["context"]["publicSha"], twin["workspaceSha"])
        if not any(subprocess.run(["git", "-C", str(remote), "cat-file", "-e", f"{sha}^{{commit}}"], capture_output=True, check=False).returncode == 0 for sha in commits):
            raise SystemExit(f"{remote} is from other records: it has neither the commit {commits[0]} nor {commits[1]}. Remove that folder, and run the command again.")
        say(f"kept {remote}: it exists")
        return
    t = json.loads((corpus.BENCH / twin["plan"]).read_text())["cutoff"]
    work, part = remote.with_name(f"{remote.name}.work"), remote.with_name(f"{remote.name}.part")
    shutil.rmtree(work, ignore_errors=True)
    # Only the published folders: another tool can leave files in the tree.
    for folder in (path for path in (*targets(name)[1], tree / "knowledge") if path.is_dir()):
        shutil.copytree(folder, work / folder.name)
    for path, text in source_files(twin, t).items():
        (work / path).parent.mkdir(parents=True, exist_ok=True)
        (work / path).write_text(text)
    sha = commit_context(work, part, t)
    shutil.rmtree(work)
    if sha != twin["context"]["publicSha"]:
        shutil.rmtree(part)
        raise SystemExit(f"the records of {name} are not the published ones: they give the commit {sha}, not {twin['context']['publicSha']}. Remove {tree}, and run `orgbench fetch {name}` again.")
    part.rename(remote)
    say(f"made {remote} at {sha}")


def main():
    parser = argparse.ArgumentParser(prog="orgbench ingest", description="Put the published records of a twin into the bench stack, for the arm ctx.")
    parser.add_argument("twin", choices=TWINS, metavar="TWIN", help=", ".join(TWINS))
    parser.add_argument("--cap-usd", type=float, help="the most that this call can spend (default: only show the cost)")
    args = parser.parse_args()
    name, twin = args.twin, corpus.load_twin(args.twin)
    [tree, *_], _ = targets(name)
    if not tree.is_dir():
        raise SystemExit(f"no records of {name} on this host: run `orgbench fetch {name}` first")
    lock = stack_lock()  # noqa: F841 (held until this process ends)
    make_remote(name, twin, tree)
    left = ingest_left(name, tree)
    needed = round(left * 1.2, 2)
    say(f"The ingest of {name} costs about ${left:.2f}. Give it a cap of ${needed:.2f} or more.")
    if args.cap_usd is None:
        return 0
    if args.cap_usd < needed:
        raise SystemExit("the cap is too small, and this call spent nothing")
    # The stack builds the image of the default twin.
    if image := twin.get("codesearchImage"):
        build_codesearch(image, image.split(":")[1].removeprefix("main-"))
    key = os.environ.get("MODEL_PROVIDER_API_KEY")
    stack({"MODEL_PROVIDER_API_KEY": key} if key else {}, "up", name, f"--cap-usd={args.cap_usd:.2f}")
    say(f"The stack holds {name}. Next: the runs of the arm ctx (README.md, \"Run the arm ctx\")")
    return 0


if __name__ == "__main__":
    sys.exit(main())
