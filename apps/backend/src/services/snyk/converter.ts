import {
  SNYK_REGIONS,
  type SnykRegion,
} from "../../domain/workspace-sources/providers/snyk.js"
import { maskCredentials } from "../../domain/workspaces/mask-credentials.js"
import { scrubForModel } from "../../retrieval/services/scrubForModel.js"
import { githubRepositoryUrl } from "../buildkite/converter.js"
import {
  customerLine,
  customerPlainLine,
  customerText,
  isUnsafeMarkdown,
  safeHref,
  stripped,
} from "../connectors/customer-text.js"
import { connectorPathSegment } from "../connectors/path-segment.js"
import type { GitFileChange } from "../git/file-change.js"
import {
  SNYK_DECISIONS,
  type SnykAcceptedRisk,
  type SnykDecision,
} from "./accepted-risks.js"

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
 * ids, so a new name or repository of the project does not change the path.
 * It has the organization too: a source that names a project under a wrong
 * organization then never gets the files that another source selected.
 */
export function snykProjectRoot(project: {
  organization: string
  id: string
}): string {
  return `snyk/projects/${connectorPathSegment(project.organization)}/${connectorPathSegment(project.id)}/`
}

/**
 * Plain data of Snyk after the secret scrubber (ADR-072). The strip is first:
 * a hidden character inside a token hides it from the scrubber, and a later
 * strip would make the token whole again.
 */
export const scrubbed = <T>(value: T): Promise<T> =>
  scrubForModel(
    JSON.parse(JSON.stringify(value), (_key, item: unknown) =>
      typeof item === "string" ? stripped(item) : item,
    ) as T,
  )

/** The most accepted risks in one file. */
const RISKS_PER_FILE = 100

/**
 * Text without tokens of a known form, then without a value that a credential
 * name introduces (`password: x`, `"api_key": "x"`, `Cookie: sid=x`). A reason
 * is often about a token or a cookie ("The token is public: it only reads"),
 * so only the value goes away, and only when no other word is between the name
 * and the separator. Spaces, quotes, and Markdown marks can be on both sides of
 * the separator, and an authorization scheme can come before the value. The known forms are first: they need the scheme. The strip makes
 * a full-width colon and a hidden mark visible to the rules.
 */
function withoutCredentials(value: string): string {
  return maskCredentials(stripped(value))
    .replace(
      /(?<![a-z0-9])((?:set-)?cookie["'`”’*_~|\\\]\s]*[:=]["'`“”‘’*_~|>\\#\s-]*)[\w.-]{1,100}=[^\n]+/gi,
      "$1[removed]",
    )
    .replace(
      /(?<![\w.-])([\w.-]{0,40}(?:passw(?:or)?d|passphrase|pwd|secret|token|credentials?|authorization|session[-_ ]?id|(?:api|access|private|client|session|secret|signing|encryption)[-_ ]?key)["'`”’*_~|\\\]\s]*(?:=>|[:=])(?:["'`”’](?=\s))?[*_~|>\\#\s-]*(?:(?:bearer|basic|token|digest)\s+)?)("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|“[^”\n]*”|‘[^’\n]*’|\S+)/gi,
      "$1[removed]",
    )
}

const MAX_LINE = 500

/** Text of a person or of Snyk on one line, with no Markdown escape. */
export const snykPlainText = (value: string) =>
  customerPlainLine(withoutCredentials(value), { maxChars: MAX_LINE })

/** The same text as inline Markdown. */
const text = (value: string) =>
  customerLine(withoutCredentials(value), { maxChars: MAX_LINE })

/**
 * An id that Snyk or a repository gives: a vulnerability, a package, a file.
 * The rules for prose damage these (`npm:jsonwebtoken:20150331`, a version
 * with ten digits), so they apply only to a text that can have an email
 * address, a URL, or a parameter.
 */
function idText(value: string): string {
  const line = stripped(value)
  return /@[^\s/@]+[.。]|:\/\/|=/.test(line)
    ? snykPlainText(line)
    : line.replace(/\s+/g, " ").trim().slice(0, MAX_LINE)
}

/**
 * The name that Snyk gives to the project of a repository:
 * `<owner>/<repository>(<branch>):<manifest>`, with the manifests that Snyk
 * tests. The branch is optional.
 */
const REPOSITORY_PROJECT =
  /^[\w.-]+\/[\w.-]+(?:\([\w./-]+\))?:(?:[\w.-]+\/)*(?:package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|pom\.xml|build\.gradle(?:\.kts)?|build\.sbt|go\.mod|Gopkg\.lock|requirements[\w-]*\.txt|setup\.py|pyproject\.toml|poetry\.lock|Pipfile(?:\.lock)?|Gemfile(?:\.lock)?|Podfile(?:\.lock)?|Package\.swift|composer\.(?:json|lock)|packages\.config|project\.assets\.json|[\w.-]+\.(?:csproj|fsproj|vbproj|sln|tf)|mix\.exs|Dockerfile)$/

/**
 * The name of a project, a repository, or a branch. A person can write a
 * credential into it, so each value after a credential name goes away. The
 * one exception is a name with the full form of a project of a repository, for
 * example `acme/csrf-token:package.json`.
 */
export const snykName = (value: string) =>
  idText(REPOSITORY_PROJECT.test(value) ? value : withoutCredentials(value))

/** An id or a name, made safe already, as inline Markdown. */
function inline(safe: string): string {
  const line = safe.replace(/[\\[\]<>`]/g, (mark) =>
    mark === "<" ? "&lt;" : mark === ">" ? "&gt;" : `\\${mark}`,
  )
  return isUnsafeMarkdown(line) ? text(safe) : line
}
const id = (value: string) => inline(idText(value))
const name = (value: string) => inline(snykName(value))

function link(label: string, url: string | null): string {
  const target = url ? safeHref(url, "queries") : null
  return target ? `[${name(label)}](${target})` : name(label)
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

/** Distinct values, at most ten, so that a large image does not fill a file. */
function listOf(values: readonly string[]): string {
  const distinct = [...new Set(values)].sort()
  const shown = distinct.slice(0, 10).map(id).join(", ")
  return distinct.length > 10
    ? `${shown}, and ${distinct.length - 10} more`
    : shown
}

function decisionLines(ignore: SnykDecision): string[] {
  const acceptedAt = timeOf(ignore.createdAt)
  const endsAt = timeOf(ignore.expires)
  const lines = [
    `- Decision: ${SNYK_DECISIONS[ignore.type]}`,
    `- Accepted by: ${text(ignore.by)}`,
    `- Accepted at: ${acceptedAt}`,
    ...(endsAt
      ? [
          `- Ends at: ${endsAt}. After this time, the risk is not accepted any more.`,
        ]
      : []),
    ...(ignore.untilFixable
      ? ["- Ends when Snyk has a fix for the issue."]
      : []),
    ...(!endsAt && !ignore.untilFixable ? ["- Ends at: no end date"] : []),
    ...(ignore.onlyPackage === null
      ? []
      : ["- Applies to: some dependency paths of the project only"]),
  ]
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
  organization: { id: string; name: string; slug: string }
  project: SnykProjectForMirror
  accepted: readonly SnykAcceptedRisk[]
  /** The number of issues with an active ignore that is not a full decision. */
  incomplete: number
  /** The number of ignored issues with no active decision that ctxpipe can read. */
  unexplained: number
}): GitFileChange[] {
  const { organization, project, incomplete, unexplained } = input
  const root = snykProjectRoot({
    organization: organization.id,
    id: project.id,
  })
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
      ["organization", snykPlainText(organization.name)],
      ["project", snykName(project.name)],
      ["snyk_id", project.id],
      ["url", url],
      ["repository_url", repositoryUrl],
      ["target_file", project.targetFile && snykName(project.targetFile)],
      ["created_at", timeOf(project.createdAt)],
      ["expires_at", nearestEnd(risks)],
    ])
    if (index > 0)
      return {
        path: `${root}${pageName(index)}`,
        content: [
          ...header,
          `# ${name(project.name)}: accepted risks, part ${index + 1}`,
          "",
          `- Project: [${name(project.name)}](project.md)`,
          "",
          ...RISKS_INTRO,
          ...risks.flatMap(riskSection),
        ].join("\n"),
      }
    const counts = project.issueCounts
    const optional = (label: string, value: string | null, write = text) =>
      value ? [`- ${label}: ${write(value)}`] : []
    return {
      path: `${root}project.md`,
      content: [
        ...header,
        `# ${name(project.name)}`,
        "",
        `- Snyk: ${link(project.name, url)}`,
        ...optional("Organization", organization.name),
        ...(project.targetName || repositoryUrl
          ? [
              `- Repository or image: ${link(project.targetName ?? repositoryUrl ?? "", repositoryUrl)}`,
            ]
          : []),
        ...optional("File", project.targetFile, name),
        ...optional("Branch or tag", project.targetReference, name),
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
        ...(risks.length
          ? RISKS_INTRO
          : [
              incomplete
                ? "No accepted risk has a full decision."
                : "No risk is accepted.",
              "",
            ]),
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
        ...(incomplete
          ? [
              "## Active ignores with no full decision",
              "",
              `In Snyk, ${incomplete} more ${incomplete === 1 ? "issue has an active ignore" : "issues have an active ignore"} in which the reason, the type, the person, or the date is missing or not valid. A person must look at ${incomplete === 1 ? "it" : "them"} in Snyk before somebody fixes ${incomplete === 1 ? "it" : "them"} or accepts ${incomplete === 1 ? "it" : "them"} again.`,
              "",
            ]
          : []),
        ...(unexplained
          ? [
              "## Ignored issues that are not in this list",
              "",
              `Snyk ignores ${unexplained} more ${unexplained === 1 ? "issue" : "issues"}, but ctxpipe can read no active decision of a person. For example, the decision ended, nobody approved it, it is for another version of the package, or it is in a policy of the Snyk group or in a \`.snyk\` file. Do not read these issues as accepted.`,
              "",
            ]
          : []),
      ].join("\n"),
    }
  })
}
