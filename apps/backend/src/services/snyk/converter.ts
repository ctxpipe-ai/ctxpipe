import {
  SNYK_REGIONS,
  type SnykRegion,
} from "../../domain/workspace-sources/providers/snyk.js"
import { maskCredentials } from "../../domain/workspaces/mask-credentials.js"
import { githubRepositoryUrl } from "../buildkite/converter.js"
import {
  customerLine,
  customerPlainLine,
  customerText,
  safeHref,
} from "../connectors/customer-text.js"
import { connectorPathSegment } from "../connectors/path-segment.js"
import type { GitFileChange } from "../git/file-change.js"
import type { SnykAcceptedRisk, SnykIgnore } from "./accepted-risks.js"

export type SnykProjectForMirror = {
  id: string
  name: string
  /** The package manager or the kind of scan, for example `npm` or `sast`. */
  type: string | null
  origin: string | null
  active: boolean
  createdAt: string | null
  targetName: string | null
  targetUrl: string | null
  targetFile: string | null
  /** The branch or the image tag. */
  targetReference: string | null
  businessCriticality: string[]
  tags: string[]
  issueCounts: {
    critical: number
    high: number
    medium: number
    low: number
  } | null
}

/**
 * The folder of one project in a Workspace source (ADR-096). It has only the
 * id, so a new name or repository of the project does not change the path.
 */
export function snykProjectRoot(projectId: string): string {
  return `snyk/projects/${connectorPathSegment(projectId)}/`
}

/** The most accepted risks in one file. */
const RISKS_PER_FILE = 100

/**
 * Text without a value that a credential name introduces (`password: x`,
 * `"api_key": "x"`), then without tokens of a known form. The rule of the
 * Sentry connector (ADR-084) removes the rest of the line after such a name.
 * That is wrong here: a reason is often about a token or a cookie ("The token
 * is public: it only reads"). So this rule removes one value, and only when
 * the name stands directly before the separator.
 */
function withoutCredentials(value: string): string {
  return maskCredentials(
    value.replace(
      /(?<![\w.-])([\w.-]{0,40}(?:passw(?:or)?d|passphrase|pwd|secret|token|credentials?|(?:api|access|private|client)[-_ ]?key)["'`\]]{0,3}\s{0,4}(?:=>|[:=])\s{0,4})("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|\S+)/gi,
      "$1[removed]",
    ),
  )
}

const MAX_LINE = 500

/** Text of a person or of Snyk on one line, for the front matter. */
const plain = (value: string) =>
  customerPlainLine(withoutCredentials(value), { maxChars: MAX_LINE })

/** The same text as inline Markdown. */
const text = (value: string) =>
  customerLine(withoutCredentials(value), { maxChars: MAX_LINE })

function link(label: string, url: string | null): string {
  const target = url ? safeHref(url, "queries") : null
  return target ? `[${text(label)}](${target})` : text(label)
}

/** An ISO time without the part below a second, or null for other text. */
function timeOf(value: string | null): string | null {
  const time = value === null ? Number.NaN : Date.parse(value)
  return Number.isNaN(time)
    ? null
    : new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z")
}

/**
 * The band of an issue count. The exact number changes with each scan, and
 * the band does not, so a scan rarely changes the file.
 */
function countBand(count: number): string {
  if (count >= 100) return "100 or more"
  if (count >= 10) return "10 to 99"
  return count >= 1 ? "1 to 9" : "none"
}

const DECISIONS = new Map([
  ["not-vulnerable", "Not vulnerable"],
  ["wont-fix", "Will not fix"],
  ["temporary-ignore", "Ignored for a limited time"],
])

/** Distinct values, at most ten, so that a large image does not fill a file. */
function listOf(values: readonly string[]): string {
  const distinct = [...new Set(values)].sort()
  const shown = distinct.slice(0, 10).map(text).join(", ")
  return distinct.length > 10
    ? `${shown}, and ${distinct.length - 10} more`
    : shown
}

function decisionLines(ignore: SnykIgnore): string[] {
  const acceptedAt = timeOf(ignore.createdAt)
  const endsAt = timeOf(ignore.expires)
  const lines = [
    `- Decision: ${DECISIONS.get(ignore.type ?? "") ?? "Ignored"}`,
    ...(ignore.by ? [`- Accepted by: ${text(ignore.by)}`] : []),
    ...(acceptedAt ? [`- Accepted at: ${acceptedAt}`] : []),
    ...(endsAt
      ? [
          `- Ends at: ${endsAt}. After this time, the risk is not accepted any more.`,
        ]
      : []),
    ...(ignore.untilFixable
      ? ["- Ends when Snyk has a fix for the issue."]
      : []),
    ...(!endsAt && !ignore.untilFixable ? ["- Ends at: no end date"] : []),
    ...(ignore.allPaths
      ? []
      : ["- Applies to: some dependency paths of the project only"]),
  ]
  if (!ignore.reason?.trim()) return [...lines, "- Reason: none given"]
  const reason = customerText(withoutCredentials(ignore.reason), {
    maxChars: 4_000,
  })
  return [
    ...lines,
    "- Reason:",
    "",
    ...`${reason.text}${reason.cut ? "…" : ""}`
      .split("\n")
      .map((line) => `> ${line}`.trimEnd()),
  ]
}

function riskSection({ issue, ignores }: SnykAcceptedRisk): string[] {
  const snykIds = issue.problems.filter((id) => !id.startsWith("CVE-"))
  const cves = issue.problems.filter((id) => id.startsWith("CVE-"))
  return [
    `### ${text(issue.title)}`,
    "",
    ...(snykIds.length ? [`- Snyk id: ${listOf(snykIds)}`] : []),
    ...(cves.length ? [`- CVE: ${listOf(cves)}`] : []),
    ...(issue.weaknesses.length ? [`- CWE: ${listOf(issue.weaknesses)}`] : []),
    `- Severity: ${text(issue.severity)}`,
    ...(issue.packages.length ? [`- Package: ${listOf(issue.packages)}`] : []),
    ...(issue.files.length ? [`- File: ${listOf(issue.files)}`] : []),
    ...ignores.flatMap((ignore, index) => [
      ...(index > 0 ? [""] : []),
      ...decisionLines(ignore),
    ]),
    "",
  ]
}

function frontMatter(fields: Array<[string, string | null]>): string[] {
  return [
    "---",
    ...fields.flatMap(([name, value]) =>
      value === null ? [] : [`${name}: ${JSON.stringify(value)}`],
    ),
    "---",
    "",
  ]
}

/** The nearest end of the risks of one file. The text is old after it. */
function nearestEnd(risks: readonly SnykAcceptedRisk[]): string | null {
  return (
    risks
      .flatMap(({ ignores }) =>
        ignores.flatMap(({ expires }) => timeOf(expires) ?? []),
      )
      .sort()[0] ?? null
  )
}

const RISKS_INTRO = [
  "People accepted these risks in Snyk. Do not fix a risk again while it is accepted. A risk with an end date is accepted only until that date.",
  "",
]

/**
 * The files of one project: `project.md`, and `accepted-risks-<n>.md` for
 * the risks after the first 100. No file names an issue that nobody accepted.
 */
export function snykProjectFiles(input: {
  region: SnykRegion
  organization: { name: string; slug: string }
  project: SnykProjectForMirror
  accepted: readonly SnykAcceptedRisk[]
  /** The number of ignored issues with no active decision that ctxpipe can read. */
  unexplained: number
}): GitFileChange[] {
  const { organization, project, unexplained } = input
  const root = snykProjectRoot(project.id)
  const url = `${SNYK_REGIONS[input.region].appUrl}/org/${encodeURIComponent(organization.slug)}/project/${encodeURIComponent(project.id)}`
  const github = githubRepositoryUrl(project.targetUrl)
  const repositoryUrl =
    github ?? (project.targetUrl && safeHref(project.targetUrl, "queries"))
  // Snyk gives no order, so a stable order keeps the files the same.
  const accepted = [...input.accepted].sort((a, b) =>
    a.issue.key < b.issue.key ? -1 : a.issue.key > b.issue.key ? 1 : 0,
  )
  const pages: SnykAcceptedRisk[][] = [accepted.slice(0, RISKS_PER_FILE)]
  for (let at = RISKS_PER_FILE; at < accepted.length; at += RISKS_PER_FILE)
    pages.push(accepted.slice(at, at + RISKS_PER_FILE))
  const pageName = (index: number) => `accepted-risks-${index + 1}.md`

  return pages.map((risks, index) => {
    const header = frontMatter([
      ["source", "snyk"],
      ["organization", plain(organization.name)],
      ["project", plain(project.name)],
      ["snyk_id", project.id],
      ["url", url],
      ["repository_url", repositoryUrl],
      ["target_file", project.targetFile && plain(project.targetFile)],
      ["created_at", timeOf(project.createdAt)],
      ["expires_at", nearestEnd(risks)],
    ])
    if (index > 0)
      return {
        path: `${root}${pageName(index)}`,
        content: [
          ...header,
          `# ${text(project.name)}: accepted risks, part ${index + 1}`,
          "",
          `- Project: [${text(project.name)}](project.md)`,
          "",
          ...RISKS_INTRO,
          ...risks.flatMap(riskSection),
        ].join("\n"),
      }
    const counts = project.issueCounts
    const optional = (label: string, value: string | null) =>
      value ? [`- ${label}: ${text(value)}`] : []
    return {
      path: `${root}project.md`,
      content: [
        ...header,
        `# ${text(project.name)}`,
        "",
        `- Snyk: ${link(project.name, url)}`,
        ...optional("Organization", organization.name),
        ...(project.targetName || repositoryUrl
          ? [
              `- Repository or image: ${link(project.targetName ?? repositoryUrl ?? "", repositoryUrl)}`,
            ]
          : []),
        ...optional("File", project.targetFile),
        ...optional("Branch or tag", project.targetReference),
        ...optional("Type", project.type),
        ...optional("Origin", project.origin),
        ...optional(
          "Business criticality",
          project.businessCriticality.join(", ") || null,
        ),
        ...optional("Tags", project.tags.join(", ") || null),
        ...(project.active ? [] : ["- Snyk does not monitor this project."]),
        "",
        ...(counts
          ? [
              "## Issues in the latest scan",
              "",
              `- Critical: ${countBand(counts.critical)}`,
              `- High: ${countBand(counts.high)}`,
              `- Medium: ${countBand(counts.medium)}`,
              `- Low: ${countBand(counts.low)}`,
              "",
              "ctxpipe does not copy issues that nobody accepted. Open the project in Snyk to see them.",
              "",
            ]
          : []),
        "## Accepted risks",
        "",
        ...(risks.length ? RISKS_INTRO : ["No risk is accepted.", ""]),
        ...risks.flatMap(riskSection),
        ...(pages.length > 1
          ? [
              "## More accepted risks",
              "",
              ...pages
                .slice(1)
                .map(
                  (_, at) =>
                    `- [Accepted risks, part ${at + 2}](${pageName(at + 1)})`,
                ),
              "",
            ]
          : []),
        ...(unexplained
          ? [
              "## Ignored issues that are not in this list",
              "",
              `Snyk ignores ${unexplained} more ${unexplained === 1 ? "issue" : "issues"}, but ctxpipe can read no active decision of a person. The decision ended, or it is in a policy of the Snyk group or in a \`.snyk\` file. Do not read these issues as accepted.`,
              "",
            ]
          : []),
      ].join("\n"),
    }
  })
}
