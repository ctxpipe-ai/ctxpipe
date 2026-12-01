"""Each attempt of run.py starts the hourly host disk run of the factory (CTX-1825).

The tests run harbor_run(), the start of an attempt, in a venv whose `harbor`
is a stand-in, as the bench's venv has the real one beside its Python. A
stand-in `factory` on PATH records its arguments and environment, waits, and
prints a line. Run: python3 host_disk_test.py
"""

import json
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parent

FACTORY = """#!/bin/sh
echo factory >> "$HOME/order"
python3 -c 'import json, os, sys; json.dump({"argv": sys.argv[1:], "env": dict(os.environ)}, open(os.environ["HOME"] + "/call.json", "w"))' "$@"
sleep 1
echo "factory: host disk run: nothing to remove; 500.0 GB free, was 500.0 GB."
"""

HARBOR = """#!/bin/sh
echo "harbor $*" >> "$HOME/order"
"""


def attempt(with_factory):
    """Runs harbor_run() in a new process of a venv, with a key in the environment of the bench.

    Returns the output of that process and of the run that it started, the
    time that the process took until it ended, and its HOME.
    """
    home = Path(tempfile.mkdtemp())
    venv = home / "venv"
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(venv)], check=True)
    (venv / "bin" / "harbor").write_text(HARBOR)
    (venv / "bin" / "harbor").chmod(0o755)
    path = "/usr/bin:/bin"
    if with_factory:
        fake = home / "bin"
        fake.mkdir()
        (fake / "factory").write_text(FACTORY)
        (fake / "factory").chmod(0o755)
        path = f"{fake}:{path}"
    env = {
        "PATH": path,
        "HOME": str(home),
        "DOCKER_HOST": "unix:///tmp/test-docker.sock",
        "ANTHROPIC_API_KEY": "sk-test-not-for-the-run",
    }
    script = f"import run; run.harbor_run({str(home / 'job.json')!r}, {{'HOME': {str(home)!r}}}); print('returned', flush=True)"
    started = time.time()
    process = subprocess.Popen([str(venv / "bin" / "python3"), "-c", script], cwd=BENCH, env=env, stdout=subprocess.PIPE, text=True)
    process.wait()
    took = time.time() - started
    # The host disk run keeps the output open until it ends.
    output = process.stdout.read()
    return output, took, home


class EachAttemptStartsTheHostDiskRun(unittest.TestCase):
    def test_starts_it_with_harbor_in_the_background_with_no_key_and_shows_its_line(self):
        output, took, home = attempt(with_factory=True)
        # Both start; which one writes first is up to the scheduler.
        self.assertEqual(sorted((home / "order").read_text().splitlines()), ["factory", f"harbor run --config {home / 'job.json'} --yes --no-delete"])
        # The attempt does not wait for the host disk run (it waits 1 s).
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

    def test_runs_harbor_also_without_factory(self):
        output, _, home = attempt(with_factory=False)
        self.assertEqual((home / "order").read_text().splitlines(), [f"harbor run --config {home / 'job.json'} --yes --no-delete"])
        self.assertEqual(output.splitlines(), ["returned"])


if __name__ == "__main__":
    unittest.main()
