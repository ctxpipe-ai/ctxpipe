import { spawnSync } from "node:child_process"

import { SetupError } from "./twin.ts"

/**
 * `text` with each secret replaced by `[REDACTED:<rule id>]` (ADR-072). The
 * judge runs on the host of a user, who has no build of the converter of the
 * backend. Thus the package runs the Kingfisher binary of its locked Python
 * environment (`kingfisher-bin` of requirements.txt; `record.py` gives its
 * path in ORGBENCH_SCRUBBER).
 *
 * The scan sends nothing: no validation of a secret and no update check. It
 * gets no key in its environment. After the replacement it scans again, and
 * the call fails when a secret is still there.
 */
export function scrub(
  text: string,
  binary = process.env.ORGBENCH_SCRUBBER,
): string {
  // The password of a URL: Kingfisher has no rule for it (the same rule as
  // in apps/backend/converter/src/scrub.rs).
  return scrubKeys(
    text.replace(
      /[a-z][a-z0-9+.-]*:\/\/[^\s"<>`]*:[^\s"<>`]*@/gi,
      "[REDACTED:url-credentials]",
    ),
    binary,
  )
}

/** The part of `scrub` that Kingfisher does. */
export function scrubKeys(
  text: string,
  binary = process.env.ORGBENCH_SCRUBBER,
): string {
  if (!binary)
    throw new SetupError(
      "The secret scrub needs its binary: set ORGBENCH_SCRUBBER to the kingfisher binary of the OrgBench environment.",
    )
  const found = secretsOf(text, binary)
  if (found.length === 0) return text
  // The longest first: a secret can hold another one.
  const scrubbed = found
    .toSorted((a, b) => b.secret.length - a.secret.length)
    .reduce(
      (rest, { secret, rule }) => rest.replaceAll(secret, `[REDACTED:${rule}]`),
      text,
    )
  if (secretsOf(scrubbed, binary).length > 0)
    throw new Error("The secret scrub left a secret.")
  return scrubbed
}

/** The secrets that Kingfisher finds in `text`, each with its rule. */
function secretsOf(
  text: string,
  binary: string,
): { secret: string; rule: string }[] {
  const { HOME = "", TMPDIR = "" } = process.env
  const scan = spawnSync(
    binary,
    [
      "scan",
      "-",
      "--no-validate",
      "--no-update-check",
      // The text is not ours: an ignore comment in it must hide nothing.
      "--no-ignore",
      "--no-dedup",
      "--format",
      "jsonl",
    ],
    {
      input: text,
      encoding: "utf8",
      env: { HOME, TMPDIR },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    },
  )
  // Exit 0: no finding. Exit 200: findings. Each other exit is a failure.
  if (scan.error || (scan.status !== 0 && scan.status !== 200))
    throw new Error(
      `The secret scrubber failed (${scan.error?.message ?? `exit ${scan.status}`}).`,
    )
  const records = scan.stdout
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .filter((record) => record.finding)
  const secrets = records.map((record) => ({
    secret: String(record.finding.snippet ?? ""),
    rule: String(record.rule?.id ?? "secret"),
  }))
  if (
    (scan.status === 200 && secrets.length === 0) ||
    secrets.some(({ secret }) => !secret)
  )
    throw new Error("The secret scrubber gave a finding with no text.")
  return secrets
}
