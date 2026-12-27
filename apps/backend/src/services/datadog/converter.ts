import { stringify } from "yaml"

import {
  DATADOG_SITES,
  type DatadogSite,
} from "../../domain/workspace-sources/providers/datadog.js"
import { githubRepositoryUrl } from "../buildkite/converter.js"
import {
  articleText,
  safeHref,
  technicalText,
} from "../connectors/customer-text.js"
import type { GitFileChange } from "../git/file-change.js"

export type DatadogService = {
  id: string
  name: string
  namespace: string
  displayName: string | null
  description: string | null
  /** The owner, then the additional owners. */
  owners: string[]
  tags: string[]
  tier: string | null
  lifecycle: string | null
  type: string | null
  languages: string[]
  dependsOn: string[]
  componentOf: string[]
  links: Array<{ name: string | null; type: string | null; url: string }>
  contacts: Array<{
    name: string | null
    type: string | null
    contact: string
  }>
  /** The URLs of the service in PagerDuty and Opsgenie. */
  onCall: string[]
  code: Array<{ repository: string; paths: string[] }>
}

export type DatadogMonitor = {
  id: string
  name: string | null
  type: string
  query: string
  message: string | null
  escalationMessage: string | null
  tags: string[]
  priority: number | null
  draft: boolean
  thresholds: Array<{ name: string; value: number | string }>
  noDataMinutes: number | null
  onMissingData: string | null
  renotifyMinutes: number | null
  runbooks: Array<{ name: string | null; url: string }>
  createdAt: string | null
}

export type DatadogSlo = {
  id: string
  name: string
  description: string | null
  type: string
  tags: string[]
  groups: string[]
  monitorIds: string[]
  targets: Array<{ timeframe: string; target: string; warning: string | null }>
  /** How Datadog calculates the indicator, one line for each part. */
  indicator: string[]
  queries: Array<{ name: string; query: string }>
  createdAt: string | null
  updatedAt: string | null
}

export type DatadogNotebook = {
  id: string
  name: string
  type: string | null
  cells: Array<{ type: string; text: string | null; title: string | null }>
  createdAt: string | null
  updatedAt: string | null
}

/** The Datadog organization that the files come from. */
type Origin = { site: DatadogSite; datadogOrgId: string }

/**
 * A Datadog name as one path segment. Two names never share a segment: each
 * character that is not safe in a path becomes `~` and its code. Datadog
 * compares names with no case, so the segment is in lowercase.
 */
function segment(name: string): string {
  return name.toLowerCase().replace(/^\.|[^a-z0-9._-]/gu, (char) => {
    return `~${char.codePointAt(0)?.toString(16)}`
  })
}

/**
 * The folder of one scope item in a Workspace. The sources sync gives
 * ownership by path prefix, so each item has its own folder (ADR-087).
 */
export const datadogTeamRoot = (team: string) =>
  `datadog/teams/${segment(team)}/`
export const datadogServiceRoot = (service: string) =>
  `datadog/services/${segment(service)}/`
export const datadogNotebookRoot = (id: number) => `datadog/notebooks/${id}/`

/** One line of text for the front matter. */
function plainLine(text: string): string {
  const chars = Array.from(technicalText(text.replace(/\s+/g, " ")).trim())
  return chars.length > 300
    ? `${chars.slice(0, 300).join("").trimEnd()}…`
    : chars.join("")
}

/** One line of text inside Markdown, in which no link or HTML can form. */
const line = (text: string) => plainLine(text).replace(/[\\[\]<>`*]/g, "\\$&")

/**
 * Markdown that people wrote in Datadog. The shared redaction removes email
 * addresses, credentials, HTML, and links that are not https. When one link
 * is not safe, it makes the whole text inert, so each link is safe before:
 * - a link inside Datadog (`/monitors/7`) gets the address of the site;
 * - another link that is not https keeps its text;
 * - an image becomes its text: Datadog hosts it behind a sign-in.
 */
function markdown(text: string, { site }: Origin): string {
  const maxLength = 100_000
  let kept = text.replace(/\r\n?/g, "\n")
  if (kept.length > maxLength)
    kept = `${kept.slice(0, kept.lastIndexOf("\n", maxLength) + 1 || maxLength)}\n(The rest of this text is in Datadog.)`
  const linked = kept
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, index) =>
      index % 2
        ? part
        : part.replace(
            /(!?)\[([^\]\n]{0,300})\]\(\s*<?((?:[^()\s<>]|\([^()\s<>]*\)){0,4000})>?(?:\s+"[^"\n]*")?\s*\)/g,
            (_link, image: string, label: string, href: string) => {
              if (image) return `(Image: ${label.trim() || "no text"})`
              const target = webUrl(
                /^\/(?!\/)/.test(href)
                  ? `${DATADOG_SITES[site].appUrl}${href}`
                  : href,
              )
              return target ? `[${label}](${target})` : label
            },
          ),
    )
    .join("")
  return articleText(linked, "technical").trim()
}

/** A query as a code block. The fence is longer than each fence in it. */
function codeBlock(text: string): string {
  const code = technicalText(text.replace(/\r\n?/g, "\n")).trim()
  const longest = Math.max(
    2,
    ...Array.from(code.matchAll(/`+/g), ([run]) => run.length),
  )
  const fence = "`".repeat(longest + 1)
  return `${fence}\n${code}\n${fence}`
}

/** An https URL with no credential and no email address, or null. */
function webUrl(url: string): string | null {
  return technicalText(url.replace(/%40/g, "@")).includes("[email removed]")
    ? null
    : safeHref(url, "credential-links")
}

/**
 * A link, or its name when the URL is not safe. A URL can be the only name of
 * an item, so a refused URL is never the text: it can hold a credential.
 */
function link(name: string | null, url: string): string {
  const target = webUrl(url)
  const label = name && name !== url ? line(name) : null
  if (target) return `[${label ?? line(url)}](${target})`
  // A contact can be a handle, which is not a URL.
  return label ?? (/[/:?=]/.test(url) ? "(link removed)" : line(url))
}

/** The https URL of a git remote, without `.git`, or null. */
function repositoryUrl(remote: string): string | null {
  return (
    githubRepositoryUrl(remote) ??
    webUrl(remote.trim())
      ?.replace(/\/+$/, "")
      .replace(/\.git$/, "") ??
    null
  )
}

/** The values of a tag key, for example the teams of `team:payments`. */
function tagValues(tags: readonly string[], key: string): string[] {
  const values = tags
    .filter((tag) => tag.toLowerCase().startsWith(`${key}:`))
    .map((tag) => plainLine(tag.slice(key.length + 1)).toLowerCase())
  return [...new Set(values)].filter(Boolean).sort()
}

const sorted = (values: readonly string[]) =>
  [...new Set(values.map((value) => plainLine(value)))].filter(Boolean).sort()

/** A bullet for each value that is present. */
const bullets = (values: Array<[string, string | number | null]>) =>
  values
    .flatMap(([name, value]) =>
      value === null || value === "" ? [] : [`- ${name}: ${value}`],
    )
    .join("\n")

const names = (values: readonly string[]) =>
  sorted(values)
    .map((value) => line(value))
    .join(", ")

function file(input: {
  path: string
  origin: Origin
  type: string
  title: string
  /** Null and an empty list stay out. */
  metadata: Record<string, unknown>
  sections: Array<string | null>
}): GitFileChange {
  const metadata = Object.fromEntries(
    Object.entries({
      source: "datadog",
      type: input.type,
      datadog_site: input.origin.site,
      datadog_org: input.origin.datadogOrgId,
      title: plainLine(input.title),
      ...input.metadata,
    }).filter(
      ([, value]) =>
        value !== null && !(Array.isArray(value) && value.length === 0),
    ),
  )
  return {
    path: input.path,
    content: `${[
      `---\n${stringify(metadata, { lineWidth: 0 }).trimEnd()}\n---`,
      `# ${line(input.title)}`,
      ...input.sections.filter((section) => section),
    ].join("\n\n")}\n`,
  }
}

const section = (title: string, body: string) =>
  body ? `## ${title}\n\n${body}` : null

const list = (items: readonly string[]) =>
  items.map((item) => `- ${item}`).join("\n")

function serviceFile(
  path: string,
  origin: Origin,
  service: DatadogService,
): GitFileChange {
  // An owner can be a person. Their address is not a team.
  const owners = service.owners.filter(
    (owner) => !technicalText(owner).includes("[email removed]"),
  )
  const links = [...service.links].sort((a, b) => a.url.localeCompare(b.url))
  // A repository is a code location, or a link of the type `repo`.
  const code = [
    ...service.code,
    ...links
      .filter((item) => item.type?.toLowerCase() === "repo")
      .map((item) => ({ repository: item.url, paths: [] as string[] })),
  ].flatMap(({ repository, paths }) => {
    // A link can go to a folder of the repository on GitHub.
    const folder =
      /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/(?:tree|blob)\/[^/]+\/([^?#]+)/i.exec(
        repository.trim(),
      )
    const url = repositoryUrl(folder?.[1] ?? repository)
    return url
      ? [
          {
            repository: url,
            paths: sorted(folder?.[2] ? [...paths, folder[2]] : paths),
          },
        ]
      : []
  })
  const locations = code.filter(
    (item, index) =>
      code.findIndex((other) => other.repository === item.repository) ===
        index || item.paths.length > 0,
  )
  return file({
    path,
    origin,
    type: "service",
    title: service.displayName || service.name,
    metadata: {
      service: plainLine(service.name).toLowerCase(),
      namespace:
        service.namespace === "default" ? null : plainLine(service.namespace),
      teams: sorted(owners.map((owner) => owner.toLowerCase())),
      tier: service.tier && plainLine(service.tier),
      lifecycle: service.lifecycle && plainLine(service.lifecycle),
      code_locations: locations,
      tags: sorted(service.tags),
    },
    sections: [
      service.description && markdown(service.description, origin),
      bullets([
        ["Service", line(service.name)],
        ["Owner teams", names(owners)],
        ["Tier", service.tier && line(service.tier)],
        ["Lifecycle", service.lifecycle && line(service.lifecycle)],
        ["Type", service.type && line(service.type)],
        ["Languages", names(service.languages)],
        ["Depends on", names(service.dependsOn)],
        ["Part of", names(service.componentOf)],
      ]),
      section(
        "Code",
        list(
          locations.map(({ repository, paths }) =>
            [
              `[${line(repository)}](${repository})`,
              ...(paths.length
                ? [
                    paths
                      .map((item) => `\`${item.replace(/`/g, "")}\``)
                      .join(", "),
                  ]
                : []),
            ].join(": "),
          ),
        ),
      ),
      section(
        "Links",
        list(
          links
            .filter((item) => item.type?.toLowerCase() !== "repo")
            .map(
              (item) =>
                `${line(item.type || "link")}: ${link(item.name, item.url)}`,
            ),
        ),
      ),
      section(
        "Contacts",
        list([
          ...service.contacts
            .filter((contact) => contact.type?.toLowerCase() !== "email")
            .map(
              (contact) =>
                `${line(contact.type || "contact")}: ${link(contact.name, contact.contact)}`,
            )
            .sort(),
          ...service.onCall.map((url) => `on-call: ${link(null, url)}`),
        ]),
      ),
    ],
  })
}

function monitorFile(
  root: string,
  origin: Origin,
  monitor: DatadogMonitor,
): GitFileChange {
  const url = `${DATADOG_SITES[origin.site].appUrl}/monitors/${monitor.id}`
  return file({
    path: `${root}monitors/${segment(monitor.id)}.md`,
    origin,
    type: "monitor",
    title: monitor.name || `Monitor ${monitor.id}`,
    metadata: {
      monitor_id: monitor.id,
      url,
      services: tagValues(monitor.tags, "service"),
      teams: tagValues(monitor.tags, "team"),
      priority: monitor.priority,
      tags: sorted(monitor.tags),
      // Not the time of the last edit: a mute also changes that time.
      created_at: monitor.createdAt,
    },
    sections: [
      bullets([
        ["Datadog", `[Monitor ${monitor.id}](${url})`],
        ["Type", line(monitor.type)],
        ["Priority", monitor.priority === null ? null : `P${monitor.priority}`],
        ["Status", monitor.draft ? "draft, it sends no notification" : null],
        [
          "Alerts with no data",
          monitor.noDataMinutes === null
            ? null
            : `after ${monitor.noDataMinutes} minutes`,
        ],
        [
          "On missing data",
          monitor.onMissingData && line(monitor.onMissingData),
        ],
        [
          "Notifies again",
          monitor.renotifyMinutes
            ? `every ${monitor.renotifyMinutes} minutes`
            : null,
        ],
      ]),
      section("Query", codeBlock(monitor.query)),
      section(
        "Thresholds",
        list(
          [...monitor.thresholds]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(({ name, value }) => `${line(name)}: ${line(String(value))}`),
        ),
      ),
      section(
        "Runbooks",
        list(monitor.runbooks.map((item) => link(item.name, item.url))),
      ),
      section("Message", markdown(monitor.message ?? "", origin)),
      section(
        "Escalation message",
        markdown(monitor.escalationMessage ?? "", origin),
      ),
    ],
  })
}

function sloFile(root: string, origin: Origin, slo: DatadogSlo): GitFileChange {
  const { appUrl } = DATADOG_SITES[origin.site]
  const monitorIds = [...slo.monitorIds].sort()
  const url = `${appUrl}/slo?slo_id=${encodeURIComponent(slo.id)}`
  return file({
    path: `${root}slos/${segment(slo.id)}.md`,
    origin,
    type: "slo",
    title: slo.name,
    metadata: {
      slo_id: slo.id,
      url,
      services: tagValues(slo.tags, "service"),
      teams: tagValues(slo.tags, "team"),
      monitors: monitorIds,
      tags: sorted(slo.tags),
      created_at: slo.createdAt,
      updated_at: slo.updatedAt,
    },
    sections: [
      slo.description && markdown(slo.description, origin),
      bullets([
        ["Datadog", `[${line(slo.name)}](${url})`],
        ["Type", line(slo.type)],
        ["Groups", names(slo.groups)],
      ]),
      section(
        "Targets",
        list(
          slo.targets.map(
            ({ timeframe, target, warning }) =>
              `${line(timeframe)}: ${line(target)}%${warning ? `, warning at ${line(warning)}%` : ""}`,
          ),
        ),
      ),
      section(
        "Indicator",
        [
          ...slo.indicator.map(codeBlock),
          ...slo.queries.map(
            ({ name, query }) => `${line(name)}:\n\n${codeBlock(query)}`,
          ),
        ].join("\n\n"),
      ),
      section(
        "Monitors",
        list(
          // Not the path of the monitor file, which depends on the scope. The
          // graph finds that file by the ids in the front matter.
          monitorIds.map((id) => `[Monitor ${id}](${appUrl}/monitors/${id})`),
        ),
      ),
    ],
  })
}

type Content = {
  origin: Origin
  services: DatadogService[]
  monitors: DatadogMonitor[]
  slos: DatadogSlo[]
}

function monitorAndSloFiles(
  root: string,
  { origin, monitors, slos }: Content,
): GitFileChange[] {
  return [
    ...monitors.map((monitor) => monitorFile(root, origin, monitor)),
    ...slos.map((slo) => sloFile(root, origin, slo)),
  ]
}

/** The name of a service, with its namespace when that is not the default. */
const qualified = (service: DatadogService) =>
  service.namespace === "default"
    ? service.name
    : `${service.namespace}/${service.name}`

/** The files of one team: `team.md`, its services, its monitors, its SLOs. */
export function datadogTeamFiles(
  team: string,
  content: Content,
): GitFileChange[] {
  const root = datadogTeamRoot(team)
  const services = [...content.services].sort((a, b) =>
    qualified(a).localeCompare(qualified(b)),
  )
  const servicePath = (service: DatadogService) =>
    `services/${segment(qualified(service))}.md`
  return [
    file({
      path: `${root}team.md`,
      origin: content.origin,
      type: "team",
      title: `Team ${team}`,
      metadata: { team: team.toLowerCase() },
      sections: [
        section(
          "Services",
          list(
            services.map(
              (service) =>
                `[${line(qualified(service))}](${servicePath(service)})`,
            ),
          ) || "Datadog has no service with this owner.",
        ),
      ],
    }),
    ...services.map((service) =>
      serviceFile(`${root}${servicePath(service)}`, content.origin, service),
    ),
    ...monitorAndSloFiles(root, content),
  ]
}

/** The files of one service: its definitions, its monitors, its SLOs. */
export function datadogServiceFiles(
  service: string,
  content: Content,
): GitFileChange[] {
  const root = datadogServiceRoot(service)
  return [
    ...(content.services.length
      ? content.services.map((definition) =>
          serviceFile(
            definition.namespace === "default"
              ? `${root}service.md`
              : `${root}service--${segment(definition.namespace)}.md`,
            content.origin,
            definition,
          ),
        )
      : [
          file({
            path: `${root}service.md`,
            origin: content.origin,
            type: "service",
            title: service,
            metadata: { service: service.toLowerCase() },
            sections: [
              "The Software Catalog of Datadog has no definition of this service.",
            ],
          }),
        ]),
    ...monitorAndSloFiles(root, content),
  ]
}

/** A notebook: its text cells, and the title of each graph. */
export function datadogNotebookFile(
  origin: Origin,
  notebook: DatadogNotebook,
): GitFileChange {
  const url = `${DATADOG_SITES[origin.site].appUrl}/notebook/${notebook.id}`
  return file({
    path: `${datadogNotebookRoot(Number(notebook.id))}notebook.md`,
    origin,
    type: "notebook",
    title: notebook.name || `Notebook ${notebook.id}`,
    metadata: {
      notebook_id: notebook.id,
      url,
      notebook_type: notebook.type && plainLine(notebook.type),
      created_at: notebook.createdAt,
      updated_at: notebook.updatedAt,
    },
    sections: [
      `- Datadog: [Notebook ${notebook.id}](${url})`,
      ...notebook.cells.map((cell) =>
        cell.type === "markdown"
          ? markdown(cell.text ?? "", origin)
          : cell.title
            ? `Graph: ${line(cell.title)}`
            : null,
      ),
    ],
  })
}
