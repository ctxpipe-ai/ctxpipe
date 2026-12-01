"""The start of the hourly host disk run of the factory by run.py (CTX-1825).

A stand-in `factory` on PATH records its arguments and environment, waits,
and prints a line. Run: python3 host_disk_test.py
"""

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parent

FACTORY = """#!/bin/sh
python3 -c 'import json, os, sys; json.dump({"argv": sys.argv[1:], "env": dict(os.environ)}, open(os.environ["HOME"] + "/call.json", "w"))' "$@"
sleep 1
echo "factory: host disk run: nothing to remove; 500.0 GB free, was 500.0 GB."
"""


def start(path):
    """Runs bound_host_disk() in a new process with PATH `path` and a key in its environment.

    Returns the output of that process and of the run that it started, and
    the time that the process took until it ended.
    """
    home = tempfile.mkdtemp()
    env = {
        "PATH": path,
        "HOME": home,
        "DOCKER_HOST": "unix:///tmp/test-docker.sock",
        "ANTHROPIC_API_KEY": "sk-test-not-for-the-run",
    }
    started = time.time()
    process = subprocess.Popen(
        [sys.executable, "-c", "import run; run.bound_host_disk(); print('returned', flush=True)"],
        cwd=BENCH,
        env=env,
        stdout=subprocess.PIPE,
        text=True,
    )
    process.wait()
    took = time.time() - started
    # The run keeps the output open until it ends.
    output = process.stdout.read()
    return output, took, Path(home)


class StartsTheHostDiskRun(unittest.TestCase):
    def test_starts_it_in_the_background_with_no_key_and_shows_its_line(self):
        fake = Path(tempfile.mkdtemp())
        (fake / "factory").write_text(FACTORY)
        (fake / "factory").chmod(0o755)
        output, took, home = start(f"{fake}:/usr/bin:/bin")
        # The bench does not wait for the run.
        self.assertLess(took, 1)
        self.assertEqual(
            output.splitlines(),
            ["returned", "factory: host disk run: nothing to remove; 500.0 GB free, was 500.0 GB."],
        )
        call = json.loads((home / "call.json").read_text())
        self.assertEqual(call["argv"], ["agent-host", "disk", "--repo", str(BENCH)])
        self.assertEqual(call["env"]["DOCKER_HOST"], "unix:///tmp/test-docker.sock")
        self.assertEqual(call["env"]["FACTORY_NO_UPDATE"], "1")
        self.assertNotIn("ANTHROPIC_API_KEY", call["env"])

    def test_does_nothing_without_factory(self):
        output, _, home = start("/usr/bin:/bin")
        self.assertEqual(output.splitlines(), ["returned"])
        self.assertFalse((home / "call.json").exists())


if __name__ == "__main__":
    os.chdir(BENCH)
    unittest.main()
