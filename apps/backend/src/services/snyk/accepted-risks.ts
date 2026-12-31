import { stripped } from "../connectors/customer-text.js"

/** One issue that Snyk ignores in one project. */
export type SnykIgnoredIssue = {
  /** The id of the issue across the tests of one project. */
  key: string
  /** The id of a Snyk Code finding across the projects of one repository. */
  assetKey: string | null
  title: string
  type: string
  severity: string
  /** Snyk and CVE ids. */
  problems: string[]
  /** CWE ids. */
  weaknesses: string[]
  packages: string[]
  files: string[]
  /** Snyk says that the issue has no upgrade and no patch. */
  noFix: boolean
}

/** The decision of a person to ignore an issue. */
export type SnykIgnore = {
  /** `not-vulnerable`, `wont-fix`, or `temporary-ignore`. */
  type: string | null
  reason: string | null
  /** The display name of the person. */
  by: string | null
  createdAt: string | null
  expires: string | null
  /** The ignore ends when Snyk has a fix. */
  untilFixable: boolean
  /**
   * The package at the end of the dependency path of the ignore, as
   * `name@version`. Null when the ignore is for each path.
   */
  onlyPackage: string | null
}

/**
 * The types of a decision that Snyk documents, with the text of the file.
 * https://docs.snyk.io/developer-tools/snyk-api/reference/ignores-v1/list-all-ignores
 * https://docs.snyk.io/developer-tools/snyk-api/reference/policies/get-org-level-policies
 */
export const SNYK_DECISIONS = {
  "not-vulnerable": "Not vulnerable",
  "wont-fix": "Will not fix",
  "temporary-ignore": "Ignored for a limited time",
}

/** An ignore that says why, how, who, and when. */
export type SnykDecision = SnykIgnore & {
  type: keyof typeof SNYK_DECISIONS
  reason: string
  by: string
  createdAt: string
}

const hasText = (value: string | null) => stripped(value ?? "").trim() !== ""

const isFullDecision = (ignore: SnykIgnore): ignore is SnykDecision =>
  hasText(ignore.reason) &&
  Object.hasOwn(SNYK_DECISIONS, ignore.type ?? "") &&
  hasText(ignore.by) &&
  !Number.isNaN(Date.parse(ignore.createdAt ?? ""))

export type SnykAcceptedRisk = {
  issue: SnykIgnoredIssue
  /** At least one, each with its full decision. More than one when dependency paths have their own. */
  ignores: SnykDecision[]
}

/**
 * The ids by which an ignore can name an issue. The key of an issue starts
 * with the id that an ignore has, and a package and its version can follow:
 * `npm:hoek:20180212` ignores `npm:hoek:20180212:hoek:2.16.3`.
 */
function ignoreIdsOf(issue: SnykIgnoredIssue): string[] {
  const parts = issue.key.split(":")
  return [
    ...new Set([
      ...issue.problems,
      ...parts.map((_, index) => parts.slice(0, index + 1).join(":")),
    ]),
  ]
}

/**
 * Whether the ignore is for the package of this issue. One Snyk id can be in
 * more than one version of a package, and each has its own issue. An ignore
 * whose path does not end with the package and the version of the issue gives
 * no decision here.
 */
function coversPackage(
  { onlyPackage }: SnykIgnore,
  { packages }: SnykIgnoredIssue,
) {
  if (onlyPackage === null) return true
  const at = onlyPackage.lastIndexOf("@")
  return packages.includes(
    `${onlyPackage.slice(0, at)} ${onlyPackage.slice(at + 1)}`,
  )
}

/**
 * True until the end of the ignore: its time, or a fix when the ignore is only
 * until then. An end that is not a time, and an issue for which Snyk does not
 * say that it has no fix, count as ended: a risk with no clear end is not
 * shown as accepted.
 */
const isActive = (
  { expires, untilFixable }: SnykIgnore,
  { noFix }: SnykIgnoredIssue,
  now: Date,
) =>
  (expires === null || Date.parse(expires) > now.getTime()) &&
  (!untilFixable || noFix)

/** The active ignores that the project has for an issue, and the id they use. */
function projectIgnoresOf(
  issue: SnykIgnoredIssue,
  ignores: ReadonlyMap<string, SnykIgnore[]>,
  now: Date,
) {
  const found = ignoreIdsOf(issue).flatMap((id) =>
    (ignores.get(id) ?? [])
      .filter(
        (ignore) =>
          isActive(ignore, issue, now) && coversPackage(ignore, issue),
      )
      .map((ignore) => ({ id, ignore })),
  )
  return { id: found[0]?.id, ignores: found.map(({ ignore }) => ignore) }
}

/**
 * Whether the ignore policies of the organization can hold the decision for
 * an issue. Only Snyk Code has them, and only when the project has no active
 * ignore of its own.
 */
export const needsPolicies = (
  issue: SnykIgnoredIssue,
  ignores: ReadonlyMap<string, SnykIgnore[]>,
  now: Date,
) =>
  issue.type === "code" &&
  projectIgnoresOf(issue, ignores, now).ignores.length === 0

/**
 * Join each ignored issue with the decision of a person.
 *
 * The clock decides when an acceptance ends. Snyk changes the state of an
 * issue only when it tests the project again, so an issue can still have
 * `ignored` after the end. An issue with no active decision here (it ended,
 * or a policy of the group or a `.snyk` file ignores it) can be an open hole,
 * so it only counts in `unexplained`.
 *
 * An active ignore with no reason, known type, person, or date is not a full
 * decision, so it only counts in `incomplete`.
 */
export function acceptedRisks(input: {
  issues: readonly SnykIgnoredIssue[]
  ignores: ReadonlyMap<string, SnykIgnore[]>
  /** The ignores of Snyk Code findings, by the `assetKey` of the finding. */
  policies: ReadonlyMap<string, SnykIgnore[]>
  now: Date
}): {
  accepted: SnykAcceptedRisk[]
  incomplete: number
  unexplained: number
} {
  const accepted: SnykAcceptedRisk[] = []
  let incomplete = 0
  for (const issue of input.issues) {
    const own = projectIgnoresOf(issue, input.ignores, input.now)
    const active =
      issue.type === "code" && own.ignores.length === 0
        ? (input.policies.get(issue.assetKey ?? "") ?? []).filter((ignore) =>
            isActive(ignore, issue, input.now),
          )
        : own.ignores
    if (!active.length) continue
    const ignores = active.filter(isFullDecision)
    if (!ignores.length) {
      incomplete += 1
      continue
    }
    // Snyk gives no problem for some issues. Then the id of the ignore, or
    // the key of the issue, is the id that a reader can look up.
    const named = issue.problems.some((id) => !id.startsWith("CVE-"))
    accepted.push({
      issue: named
        ? issue
        : { ...issue, problems: [own.id ?? issue.key, ...issue.problems] },
      ignores,
    })
  }
  return {
    accepted,
    incomplete,
    unexplained: input.issues.length - accepted.length - incomplete,
  }
}
