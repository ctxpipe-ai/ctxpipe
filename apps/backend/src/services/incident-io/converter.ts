import {
  articleText,
  customerLine,
  customerText,
  safeHref,
} from "../connectors/customer-text.js"
import type { GitFileChange } from "../git/file-change.js"

type Ticket = { name: string; url: string }

/** A public incident. The client drops each other incident. */
export type IncidentIoIncident = {
  id: string
  reference: string
  name: string
  summary: string
  url: string | null
  createdAt: string
  updatedAt: string
  severity: { id: string; name: string }
  status: string
  statusCategory: string
  type: string | null
  /** The incident timestamps that have a value, for example "Fixed at". */
  times: Array<{ name: string; at: string }>
  leads: string[]
  catalogEntryIds: string[]
  teamIds: string[]
  ticket: Ticket | null
}

export type IncidentIoFollowUp = {
  title: string
  description: string
  status: string
  priority: string | null
  assignee: string | null
  ticket: Ticket | null
}

export type IncidentIoPostmortem = {
  id: string
  title: string
  status: string
  /** False for a document in another tool: ctxpipe keeps only its link. */
  inApp: boolean
  url: string
  updatedAt: string
}

export type IncidentIoCatalogEntry = {
  name: string
  kind: "service" | "team"
  attributes: Array<{ name: string; value: string }>
}

/** An incident with the data that ctxpipe joins from the other lists. */
export type IncidentIoIncidentForMirror = {
  incident: IncidentIoIncident
  followUps: IncidentIoFollowUp[]
  postmortems: IncidentIoPostmortem[]
  /** The services and teams that the incident names. */
  catalog: IncidentIoCatalogEntry[]
}

/**
 * The folder of one severity in a Workspace source (ADR-088). The sources sync
 * gives ownership by path prefix, so each severity has its own folder.
 */
export function incidentIoSeverityRoot(severityId: string): string {
  return `incident-io/severities/${severityId}/incidents/`
}

const incidentPath = (incident: IncidentIoIncident) =>
  `${incidentIoSeverityRoot(incident.severity.id)}${incident.reference}.md`

export const incidentIoPostmortemPath = (incident: IncidentIoIncident) =>
  `${incidentIoSeverityRoot(incident.severity.id)}${incident.reference}.post-mortem.md`

/**
 * Text in which an encoded `@` or `.` of a URL is the character, so that the
 * shared redaction finds the email address in the path of a URL.
 */
const emailsShown = (text: string) =>
  text
    .replace(/%(?:25){0,3}40/g, "@")
    .replace(/(@[^\s/@%]{1,200})%(?:25){0,3}2e/gi, "$1.")

const line = (text: string, maxChars = 1_000) =>
  customerLine(emailsShown(text), { maxChars })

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

/** The https address of a link, without a credential or an email, or null. */
function linkHref(url: string): string | null {
  const href = safeHref(emailsShown(url), "full")
  return href && !/[^\s/@]@[^\s/@]+\.[^\s/@]/.test(href) ? href : null
}

/** A link, or only its text when the address is not a safe https address. */
function link(text: string, url: string): string {
  const href = linkHref(url)
  return href ? `[${line(text)}](${href})` : line(text)
}

/** The page of the incident or document in incident.io, else null. */
function incidentIoUrl(url: string | null): string | null {
  const href = url && linkHref(url)
  return href && new URL(href).hostname === "app.incident.io" ? href : null
}

function followUpLines(followUp: IncidentIoFollowUp): string[] {
  const facts = [
    line(followUp.status.replaceAll("_", " ")),
    followUp.priority ? `priority ${line(followUp.priority)}` : null,
    followUp.assignee ? `assigned to ${line(followUp.assignee)}` : null,
  ].filter(Boolean)
  const ticket = followUp.ticket
    ? `: ${link(followUp.ticket.name, followUp.ticket.url)}`
    : ""
  const description = customerText(emailsShown(followUp.description.trim()), {
    maxChars: 2_000,
  })
  return [
    `- ${line(followUp.title)} (${facts.join(", ")})${ticket}`,
    ...(description.text
      ? [
          "",
          ...description.text
            .split("\n")
            .map((text) => (text ? `  ${text}` : "")),
          ...(description.cut
            ? ["", "  \\[The rest of this text is in incident.io.\\]"]
            : []),
          "",
        ]
      : []),
  ]
}

function catalogLines(
  title: string,
  entries: readonly IncidentIoCatalogEntry[],
): string[] {
  if (!entries.length) return []
  return [
    `## ${title}`,
    "",
    ...entries.flatMap((entry) => [
      `- ${line(entry.name)}`,
      ...entry.attributes
        .slice(0, 20)
        .map(({ name, value }) => `  - ${line(name)}: ${line(value, 500)}`),
    ]),
    "",
  ]
}

/**
 * The Markdown file of an incident. `postmortem` tells the state of the
 * post-mortem file beside it: `waiting` means that ctxpipe did not read the
 * current version yet.
 */
export function incidentIoIncidentFile(
  input: IncidentIoIncidentForMirror,
  postmortem: {
    state: "copied" | "waiting"
    /** Each Workspace has the file: this sync writes or keeps it. */
    hasFile: boolean
  },
): GitFileChange {
  const { incident, followUps, postmortems } = input
  const inApp = postmortems.filter((document) => document.inApp)
  const external = postmortems.filter((document) => !document.inApp)
  const summary = customerText(emailsShown(incident.summary.trim()), {
    maxChars: 20_000,
  })
  const postmortemFile = incidentIoPostmortemPath(incident).split("/").at(-1)
  const lines = [
    ...frontMatter([
      ["source", "incident-io"],
      ["incident_io_id", incident.id],
      ["reference", incident.reference],
      ["url", incidentIoUrl(incident.url)],
      ["severity_id", incident.severity.id],
      ["status_category", line(incident.statusCategory)],
      ["created_at", incident.createdAt],
      ["updated_at", incident.updatedAt],
      ["postmortem", inApp.length ? postmortem.state : null],
      [
        "postmortem_updated_at",
        inApp.length
          ? inApp
              .map((document) => line(document.updatedAt))
              .sort()
              .join(", ")
          : null,
      ],
    ]),
    `# ${incident.reference}: ${line(incident.name)}`,
    "",
    `- Severity: ${line(incident.severity.name)}`,
    `- Status: ${line(incident.status)}`,
    ...(incident.type ? [`- Type: ${line(incident.type)}`] : []),
    ...(incident.leads.length
      ? [`- Lead: ${incident.leads.map((name) => line(name)).join(", ")}`]
      : []),
    ...(incident.ticket
      ? [`- Ticket: ${link(incident.ticket.name, incident.ticket.url)}`]
      : []),
    ...(inApp.length && postmortem.hasFile
      ? [
          `- Post-mortem: [${incident.reference} post-mortem](./${postmortemFile})`,
        ]
      : []),
    ...(inApp.length && postmortem.state === "waiting"
      ? ["- Post-mortem: ctxpipe did not copy the current version yet"]
      : []),
    ...external.map(
      (document) => `- Post-mortem: ${link(document.title, document.url)}`,
    ),
    "",
    ...(summary.text
      ? [
          "## Summary",
          "",
          summary.text,
          "",
          ...(summary.cut
            ? ["\\[The rest of this summary is in incident.io.\\]", ""]
            : []),
        ]
      : []),
    ...(incident.times.length
      ? [
          "## Key times",
          "",
          ...incident.times.map(({ name, at }) => `- ${line(name)}: ${at}`),
          "",
        ]
      : []),
    ...catalogLines(
      "Services",
      input.catalog.filter((entry) => entry.kind === "service"),
    ),
    ...catalogLines(
      "Teams",
      input.catalog.filter((entry) => entry.kind === "team"),
    ),
    ...(followUps.length
      ? ["## Follow-up actions", "", ...followUps.flatMap(followUpLines), ""]
      : []),
  ]
  return {
    path: incidentPath(incident),
    content: `${lines.join("\n").trimEnd()}\n`,
  }
}

/**
 * Post-mortem Markdown that is safe in git. An image becomes its text, a link
 * keeps only a safe https address, and the shared redaction removes email
 * addresses, phone numbers, and credentials. Longer text is cut at a line end.
 * The patterns have bounds, so that a text with many open brackets cannot
 * block the worker.
 */
function postmortemBody(markdown: string): string {
  const limit = 200_000
  const cut = markdown.length > limit
  const head = cut
    ? markdown.slice(0, Math.max(markdown.lastIndexOf("\n", limit), 0))
    : markdown
  const body = articleText(
    emailsShown(head)
      .replace(
        /!\[([^\]\n]{0,500})\]\([^)\n]{0,2000}\)/g,
        (_image, alt: string) => `\\[Image: ${line(alt) || "image"}\\]`,
      )
      .replace(
        /(?<!\\)\[([^\]\n]{0,500})\]\(\s{0,5}<?([^\s)>]{1,2000})>?(?:\s{1,5}"[^"\n]{0,500}")?\s{0,5}\)/g,
        (_link, text: string, url: string) => {
          const href = linkHref(url)
          return href ? `[${text}](${href})` : text
        },
      ),
    "full",
  ).trim()
  return cut
    ? `${body}\n\n\\[The rest of this post-mortem is in incident.io.\\]`
    : body
}

/** The Markdown file of the post-mortem documents of one incident. */
export function incidentIoPostmortemFile(input: {
  incident: IncidentIoIncident
  documents: ReadonlyArray<IncidentIoPostmortem & { markdown: string }>
}): GitFileChange {
  const { incident, documents } = input
  const lines = [
    ...frontMatter([
      ["source", "incident-io"],
      ["incident_io_id", documents.map(({ id }) => id).join(", ")],
      ["incident_id", incident.id],
      ["reference", incident.reference],
      ["url", incidentIoUrl(documents[0]?.url ?? null)],
      ["created_at", incident.createdAt],
    ]),
    `Incident: [${incident.reference}](./${incident.reference}.md)`,
    "",
    ...documents.flatMap((document) => [
      `# ${line(document.title)}`,
      "",
      `- Status: ${line(document.status.replaceAll("_", " "))}`,
      "",
      postmortemBody(document.markdown),
      "",
    ]),
  ]
  return {
    path: incidentIoPostmortemPath(incident),
    content: `${lines.join("\n").trimEnd()}\n`,
  }
}
