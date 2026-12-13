"""The secret scan of each published file: the archives (data.py) and the receipts (receipts.py).

Two layers (ADR-075 decision 14): the shapes of a key below, then the secret
scrub of the judge calls (src/scrub.ts, ADR-072). Each puts a marker in place
of a value.

The URL rule here takes only the form `scheme://user:password@`. It takes the
scheme too: Kingfisher reads `scheme://[REDACTED:key]@` as a login again. A
port is no password, so `host:8080/path@v1` stays. The rule of the judge also
takes a link with an address in it
(`lists.apache.org/list.html?dev@flink.apache.org`): a judge can read the
marker, but a published record must keep the link.
"""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

# The group `keep` stays: the name of a value that has no shape of its own.
KEYS = re.compile(
    r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"
    r"|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_\w{30,}"
    r"|\bgl(?:pat|dt|rt|ptt|cbt|ft|soat|agent|oas)-[\w-]{16,}"
    r"|\bxox[abpsr]-[\w-]{10,}"
    r"|\bAIza[\w-]{35}|\bATATT[\w-]{20,}|\bnpm_[A-Za-z0-9]{36}"
    r"|\bsk-(?:or|ant|proj)-[\w-]{10,}"
    # A signed link to an image of GitHub, and each other JWT.
    r"|\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----"
    r"|\b[A-Za-z][A-Za-z0-9+.-]*://[^\s/:@\"'<>`\\?#]*:(?!\d+/)[^\s\"'<>`\\?#]+@"
    # An S3 key pair (20 and 40 characters), and an API key of Zulip (32).
    r"|(?P<keep>(?i:access|secret)[._-]?(?i:access[._-]?)?(?i:key)[\"'\s:=\\]{1,8}|(?i:api[_ -]?key)[\"'\s:=\\]{1,6})"
    r"(?:[A-Za-z0-9/+]{40}|[A-Za-z0-9]{32}|[A-Za-z0-9]{20})(?![A-Za-z0-9/+])",
    re.DOTALL,
)


def without_keys(texts):
    """Each text with a marker in place of each key value."""
    if not texts:
        return []
    masked = [KEYS.sub(lambda m: (m["keep"] or "") + "[REDACTED:key]", text) for text in texts]
    env = {k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR") if k in os.environ}
    # A test gives the binary of its prerequisite.
    env["ORGBENCH_SCRUBBER"] = os.environ.get("ORGBENCH_SCRUBBER") or str(Path(sys.executable).parent / "kingfisher")
    done = subprocess.run(["node", str(Path(__file__).resolve().parents[1] / "src/scrub-cli.ts")], input=json.dumps(masked), env=env, capture_output=True, text=True, check=False)
    if done.returncode != 0:
        raise SystemExit(f"the secret scrub failed: {done.stderr[-300:]}")
    return json.loads(done.stdout)


# A string of a JSON text, with its quotes.
JSON_STRING = re.compile(r'"(?:[^"\\]|\\.)*"')


def clean_files(files):
    """The texts of `files` ({name: text}) after the secret scan, in the same order.

    A string of a JSON file can hide a key value from the rules, because it has
    escapes (`\\"`, `\\n`, `\\u0041`). Thus the scan reads each such string in its
    decoded form too, and a string that changes goes back in its own place. The
    other bytes of the file stay. The scan of the JSON text itself comes last.
    """
    names = [name for name in files if name.endswith(".json")]
    escaped = {token: json.loads(token, strict=False) for name in names for token in JSON_STRING.findall(files[name]) if "\\" in token}
    values = sorted({*escaped.values()})
    clean = dict(zip(values, without_keys(values)))
    changed = {token: json.dumps(clean[value], ensure_ascii=token.isascii()) for token, value in escaped.items() if clean[value] != value}
    texts = [JSON_STRING.sub(lambda m: changed.get(m[0], m[0]), text) if name in names else text for name, text in files.items()]
    return without_keys(texts)
