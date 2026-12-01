"""Runs one indexer and writes its exit code, wall time, CPU time and peak RSS.

Usage: measure.py <result.json> <argv...>

The values come from `wait4` on the child. The peak RSS is `ru_maxrss` of the
child and of the children that it waited for (KiB on Linux). The CPU time is
the user time plus the system time of all threads of these processes. This is
the method of measure.py of the pyrefly accuracy harness
(apps/codesearch/src/scipAccuracy/), with the CPU time added.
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
wall = time.monotonic() - start
code = os.waitstatus_to_exitcode(status)
with open(result_path, "w", encoding="utf-8") as result:
    json.dump(
        {
            # A negative exit code is the number of the signal that stopped
            # the child (-9: the kernel stopped it at the memory limit).
            "exitCode": code,
            "wallSeconds": round(wall, 3),
            "userSeconds": round(usage.ru_utime, 3),
            "systemSeconds": round(usage.ru_stime, 3),
            "peakRssKiB": usage.ru_maxrss,
        },
        result,
    )
