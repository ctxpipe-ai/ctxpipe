"""Tests of the corpus of a twin (CTX-1912): python3 -m unittest corpus_test

The tests use real git repositories in a temporary folder, and no network.
"""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import corpus


def git(*args, cwd):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True)


def commit(folder, files):
    """A git repository in `folder` with one commit of `files`; its SHA."""
    folder.mkdir(parents=True)
    git("init", "-q", cwd=folder)
    for name, text in files.items():
        (folder / name).write_text(text)
    git("add", "-A", cwd=folder)
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "c", cwd=folder)
    return subprocess.run(["git", "rev-parse", "HEAD"], cwd=folder, check=True, capture_output=True, text=True).stdout.strip()


class CorpusTest(unittest.TestCase):
    def test_a_repository_of_a_translated_twin_comes_from_its_own_host(self):
        # The GitLab twin: the plan names its repositories in the GitHub shape
        # (`gitlab-org/gitlab`), but the code is on gitlab.com. The store of the
        # twin (repos.json, field `gitlab`) gives the clone URL.
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            code = commit(tmp / "origin" / "code", {"main.go": "package main\n"})
            context = commit(tmp / "origin" / "context", {"README.md": "context\n"})
            (tmp / "store").mkdir()
            (tmp / "store" / "repos.json").write_text(json.dumps([{"fullName": "example-org/code", "url": "https://github.com/example-org/code", "gitlab": (tmp / "origin" / "code").as_uri(), "commit": code}]))
            (tmp / "plan.json").write_text(json.dumps({"corpora": [{"repositories": [{"source": "example-org/code", "sha": code}]}]}))
            twin = {"plan": str(tmp / "plan.json"), "store": str(tmp / "store"), "context": {"repo": "example-org/example-context", "sha": context, "paths": []}}
            bare = tmp / "home" / ".cache" / "ctxpipe-bench" / "stack" / "git" / "example-context.git"
            git("clone", "-q", "--bare", str(tmp / "origin" / "context"), str(bare), cwd=tmp)
            # No network: a fetch from github.com fails at once.
            env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_ALLOW_PROTOCOL": "file"}
            with mock.patch.object(corpus, "CACHE", tmp / "corpus"), mock.patch.object(Path, "home", return_value=tmp / "home"), mock.patch.dict(os.environ, env):
                view = corpus.build(twin)
            self.assertEqual((view / "repos" / "code" / "main.go").read_text(), "package main\n")

    def test_the_preamble_names_the_remote_that_the_workspace_links(self):
        # The ctx arm passes this URL in excludeRepositories: it must be the
        # URL of the Workspace, gitlab.com for a GitLab repository.
        import run

        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp) / "store"
            store.mkdir()
            (store / "repos.json").write_text(json.dumps([{"fullName": "gitlab-org/charts-gitlab", "url": "https://github.com/gitlab-org/charts-gitlab", "gitlab": "https://gitlab.com/gitlab-org/charts/gitlab", "commit": "abc"}]))
            sentence = run.checkout([("gitlab-org/charts-gitlab", "charts-gitlab"), ("example-org/code", "code")], {"store": str(store)})
        self.assertIn("https://gitlab.com/gitlab-org/charts/gitlab in /app/org/repos/charts-gitlab", sentence)
        self.assertIn("https://github.com/example-org/code in /app/org/repos/code", sentence)


if __name__ == "__main__":
    unittest.main()
