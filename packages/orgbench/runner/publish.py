"""The secret scan of each published file: the archives (data.py) and the receipts (receipts.py).

Two layers (ADR-075 decision 14). KEYS finds a key value by its shape. The
scrub of ADR-072 finds more: the `--scrub` mode of the backend converter
(`pnpm checks:prepare converter`). Both put a marker in place of a value.
"""

import json
import re
import subprocess
from pathlib import Path

CONVERTER = Path(__file__).resolve().parents[3] / "apps/backend/converter/target/release/ctxpipe-convert"
MARKER = "[REDACTED:key]"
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
    # An S3 key pair (20 and 40 characters), and an API key of Zulip (32).
    r"|(?P<keep>(?i:access|secret)[._-]?(?i:access[._-]?)?(?i:key)[\"'\s:=\\]{1,8}|(?i:api[_ -]?key)[\"'\s:=\\]{1,6})"
    r"(?:[A-Za-z0-9/+]{40}|[A-Za-z0-9]{32}|[A-Za-z0-9]{20})(?![A-Za-z0-9/+])",
    re.DOTALL,
)


def mask_keys(text):
    return KEYS.sub(lambda m: (m["keep"] or "") + MARKER, text)


def scrub(texts):
    """The secret scrub of ADR-072 on each text."""
    if not CONVERTER.is_file():
        raise SystemExit("the secret scan needs the converter: run `pnpm checks:prepare converter`")
    # U+2028 in a text ends no line of the answer, so `split`, not `splitlines`.
    done = subprocess.run([str(CONVERTER), "--scrub", "--max-memory-mb", "4096"], input=json.dumps({"id": 0, "texts": texts}) + "\n", env={}, capture_output=True, text=True, check=False)
    answer = json.loads(done.stdout.split("\n")[0]) if done.stdout else {}
    if len(answer.get("texts", [])) != len(texts):
        raise SystemExit(f"the secret scrub failed: {answer.get('error') or done.stderr[-300:]}")
    return answer["texts"]


def mask_files(texts):
    """The text of each file of an archive with no key value.

    The scrub replaces a text only when one of its key detectors found
    something. Its rule for credentials in a URL also cuts the links of a
    mailing list (`list.html?dev@flink.apache.org`), and in this data it finds
    only such links and placeholders (`user:password@host`, checked on
    2026-12-12). So on its own it changes no file.
    """
    masked = [mask_keys(text) for text in texts]
    return [clean if "[REDACTED:betterleaks." in clean else text for text, clean in zip(masked, scrub(masked))]
