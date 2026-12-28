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
  /** False when the ignore is for some dependency paths only. */
  allPaths: boolean
}

export type SnykAcceptedRisk = {
  issue: SnykIgnoredIssue
  /** At least one. More than one when dependency paths have their own. */
  ignores: SnykIgnore[]
}

/**
 * The ids by which an ignore can name an issue. The key of an issue starts
 * with the id that an ignore has, and a package and its version can follow:
 * `npm:hoek:20180212` ignores `npm:hoek:20180212:hoek:2.16.3`.
 */
function ignoreIdsOf(issue: SnykIgnoredIssue): string[] {
  const parts = issue.key.split(":")
  return [
    ...parts.map((_, index) => parts.slice(0, index + 1).join(":")),
    ...issue.problems,
  ]
}

const ignoresOf = (
  issue: SnykIgnoredIssue,
  ignores: ReadonlyMap<string, SnykIgnore[]>,
) =>
  [...new Set(ignoreIdsOf(issue))].flatMap((id) => ignores.get(id) ?? [])

/**
 * Whether the ignore policies of the organization can hold the decision for
 * an issue. Only Snyk Code has them, and only when the project has no ignore
 * of its own.
 */
export const needsPolicies = (
  issue: SnykIgnoredIssue,
  ignores: ReadonlyMap<string, SnykIgnore[]>,
) => issue.type === "code" && ignoresOf(issue, ignores).length === 0

/**
 * True until the end of the ignore. An end that is not a time counts as
 * ended: a risk with no clear end is not shown as accepted.
 */
const isActive = ({ expires }: SnykIgnore, now: Date) =>
  expires === null || Date.parse(expires) > now.getTime()

/**
 * Join each ignored issue with the decision of a person.
 *
 * The clock decides when an acceptance ends. Snyk changes the state of an
 * issue only when it tests the project again, so an issue can still have
 * `ignored` after the end. An issue with no active decision here (it ended,
 * or a policy of the group or a `.snyk` file ignores it) can be an open hole,
 * so it only counts in `unexplained`.
 */
export function acceptedRisks(input: {
  issues: readonly SnykIgnoredIssue[]
  ignores: ReadonlyMap<string, SnykIgnore[]>
  policies: ReadonlyArray<{
    conditions: Array<{ field: string; value: string }>
    ignore: SnykIgnore
  }>
  now: Date
}): { accepted: SnykAcceptedRisk[]; unexplained: number } {
  const accepted: SnykAcceptedRisk[] = []
  for (const issue of input.issues) {
    const ids = new Set(ignoreIdsOf(issue))
    const ignores = [
      ...ignoresOf(issue, input.ignores),
      ...input.policies
        .filter(
          ({ conditions }) =>
            conditions.length > 0 &&
            conditions.every(
              ({ field, value }) =>
                (field === "snyk/asset/finding/v1" &&
                  value === issue.assetKey) ||
                (field === "snyk-id" && ids.has(value)),
            ),
        )
        .map(({ ignore }) => ignore),
    ].filter((ignore) => isActive(ignore, input.now))
    if (ignores.length) accepted.push({ issue, ignores })
  }
  return { accepted, unexplained: input.issues.length - accepted.length }
}
