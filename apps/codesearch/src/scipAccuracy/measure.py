"""Runs one indexer and writes its exit code, wall time and peak RSS.

Usage: measure.py <result.json> <argv...>

The peak RSS is the `ru_maxrss` of the child and its waited-for children
(`wait4`), in KiB on Linux.
"""

import json
import os
import subprocess
import sys
import time

result_path, argv = sys.argv[1], sys.argv[2:]
start = time.monotonic()
child = subprocess.Popen(argv)
_, status, usage = os.wait4(child.pid, 0)
with open(result_path, "w", encoding="utf-8") as result:
    json.dump(
        {
            "exitCode": os.waitstatus_to_exitcode(status),
            "wallSeconds": time.monotonic() - start,
            "peakRssKiB": usage.ru_maxrss,
        },
        result,
    )
