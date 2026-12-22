import { isValidSlug } from "../../domain/workspaces/slug.js"
import { DOCS_URL } from "../../lib/docs-url.js"
import {
  loadOrgSources,
  type OrgSources,
  type SearchableSource,
  SOURCE_KINDS,
} from "./connected-sources.js"
import { listToolOrgs } from "./tool-org.js"
import { GENERAL_SEARCHABLE } from "./tool-registry.js"

/** Total limit for the server instructions (ADR-051 §5). */
export const INSTRUCTIONS_MAX_CHARS = 2_048
/** Some clients keep only the start; it names the products and the rule. */
export const INSTRUCTIONS_HEAD_CHARS = 512
/** Room for the sources in the head, before the first rule. */
const HEAD_SOURCES_CHARS = 320
/** Room for the sources in a tool description (under 2,048 in total). */
const DESCRIPTION_SOURCES_CHARS = 800

/**
 * When to start with ctxpipe, then the model "ask, open, follow" (ADR-051
 * section 12). The first line is inside the first 512 characters.
 */
export const INSTRUCTION_RULES = [
  "Start here for a question about this codebase or this organization: a change to make, a bug, a decision, an owner, an earlier attempt. Then check the code.",
  "You get what local files do not give: the links between an issue, its pull request and its discussion.",
  "How:",
  "1. search_knowledge with a short question or the key terms gives passages to answer from. A question that spans sources needs several searches.",
  "2. read_file opens the rest of a unit, or a linked item (several refs in one call).",
  "3. Each result lists its linked items. follow_links finds more.",
  "4. search_code finds code in the linked repositories.",
  "Read the code of the repository that you have open with your own tools, because ctxpipe serves the default branch. Its issues, pull requests, discussions and decisions are here.",
  "Send independent calls in parallel. Cite the refs that you used.",
  `How to use ctxpipe: ${DOCS_URL}/llms.txt`,
].join("\n")

/** The texts of one connection: they name the sources that it can search. */
export type ConnectionText = {
  instructions: string
  /** The first sentence of the `search_knowledge` description. */
  searchable: string
}

/** The texts when the sources of the connection are not known. */
export const GENERAL_CONNECTION_TEXT: ConnectionText =
  connectionText(GENERAL_SEARCHABLE)

function connectionText(searchable: string, head = searchable): ConnectionText {
  return {
    instructions: `ctxpipe: ${head}\n${INSTRUCTION_RULES}`,
    searchable,
  }
}

/** `a`, `a and b`, `a, b and c`. */
function joined(items: readonly string[]): string {
  return items.length < 2
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

/**
 * The scope names that can go into the text of an agent. A user chose a
 * name, so only one word of plain characters goes in: it cannot add a line,
 * a quote or a sentence. The product shows without a name that fails.
 */
function safeNames(scopes: readonly string[]): string[] {
  return [
    ...new Set(
      scopes.filter((scope) =>
        /^#?[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(scope),
      ),
    ),
  ].sort()
}

/**
 * One phrase for each product, for example `Linear issues (teams ENG, OPS)`,
 * with at most `maxNames` names for each scope. With 0, the products only.
 */
function sourcePhrases(
  sources: readonly SearchableSource[],
  maxNames: number,
): string[] {
  return products(sources).map((product) => {
    const own = sources.filter(({ kind }) => kind.product === product)
    const kinds = SOURCE_KINDS.filter((kind) =>
      own.some((source) => source.kind === kind),
    )
    const scopes = kinds.map((kind) => {
      if ("names" in kind) {
        const names = safeNames(
          own.flatMap((source) => (source.kind === kind ? [source.scope] : [])),
        )
        const more = names.length - maxNames
        return names.length === 0
          ? ""
          : `${kind.names}${names.slice(0, maxNames).join(", ")}${more > 0 ? ` and ${more} more` : ""}`
      }
      if (!("count" in kind)) return ""
      // The pull requests and the issues of one repository count one time.
      const count = new Set(
        own.flatMap((source) =>
          "count" in source.kind && source.kind.count[0] === kind.count[0]
            ? [source.scope]
            : [],
        ),
      ).size
      return `${count} ${kind.count[count === 1 ? 0 : 1]}`
    })
    const shown = maxNames > 0 ? [...new Set(scopes.filter(Boolean))] : []
    const contents = [...new Set(kinds.map((kind) => kind.content))]
    return `${product} ${joined(contents)}${shown.length ? ` (${shown.join("; ")})` : ""}`
  })
}

/** The product names of `sources`, in the order of `SOURCE_KINDS`. */
function products(sources: readonly SearchableSource[]): string[] {
  return [
    ...new Set(
      SOURCE_KINDS.filter((kind) =>
        sources.some((source) => source.kind === kind),
      ).map((kind) => kind.product),
    ),
  ]
}

/**
 * The sentence that says what a search reads, at most `maxChars`: for each
 * org, its products with their scopes. A long list first loses scope names,
 * then the scopes, then the split by org. It always names each product.
 */
function searchableSentence(
  orgs: readonly OrgSources[],
  maxChars: number,
): string {
  const held = orgs.flatMap(({ slug, workspaces }) => {
    const sources = workspaces.flatMap((workspace) => workspace.sources)
    return sources.length > 0 ? [{ slug, sources }] : []
  })
  if (held.length === 0)
    return "No connected source has content to search yet. list_workspaces shows the state of each source."
  for (const maxNames of [20, 8, 4, 2, 1, 0]) {
    const sentence = `Search the ${held
      .map(
        ({ slug, sources }) =>
          `${joined(sourcePhrases(sources, maxNames))} of ${slug}`,
      )
      .join("; the ")}.`
    if (sentence.length <= maxChars) return sentence
  }
  return `Search the ${joined(
    sourcePhrases(
      held.flatMap(({ sources }) => sources),
      0,
    ),
  )} of ${held.length} orgs.`
}

/**
 * The texts for `orgs`. The instructions are the sources, the rules, then
 * each org with its Workspaces, under 2,048 characters. Only slugs that pass
 * `isValidSlug` go in: a slug is text that a user chose.
 */
export function buildConnectionText(
  orgs: readonly OrgSources[],
): ConnectionText {
  const valid = orgs
    .filter((org) => isValidSlug(org.slug))
    .map((org) => ({
      ...org,
      workspaces: org.workspaces.filter(({ slug }) => isValidSlug(slug)),
    }))
  if (valid.length === 0) return GENERAL_CONNECTION_TEXT
  const text = valid.every((org) => org.known)
    ? connectionText(
        searchableSentence(valid, DESCRIPTION_SOURCES_CHARS),
        searchableSentence(valid, HEAD_SOURCES_CHARS),
      )
    : GENERAL_CONNECTION_TEXT
  const room = INSTRUCTIONS_MAX_CHARS - 1 - text.instructions.length
  // The products of each Workspace help to choose one. A list that does not
  // fit loses the products before it loses a slug.
  const withProducts = orgList(
    valid.map(({ slug, workspaces }) => ({
      slug,
      workspaces: workspaces.map((workspace) => {
        const names = products(workspace.sources)
        return names.length > 0
          ? `${workspace.slug} (${names.join(", ")})`
          : workspace.slug
      }),
    })),
    room,
  )
  const list = withProducts.complete
    ? withProducts
    : orgList(
        valid.map(({ slug, workspaces }) => ({
          slug,
          workspaces: workspaces.map((workspace) => workspace.slug),
        })),
        room,
      )
  return { ...text, instructions: text.instructions + list.text }
}

/**
 * Each org with its Workspaces, in at most `room` characters. Each org line
 * comes first; then the Workspaces fill the room one at a time for each org
 * in turn, so a large org cannot hide the others. When the list does not
 * fit, it stops at a whole entry and tells the agent to call list_workspaces.
 */
function orgList(
  orgs: ReadonlyArray<{ slug: string; workspaces: readonly string[] }>,
  room: number,
): { text: string; complete: boolean } {
  const header =
    orgs.length > 1
      ? "\n\nOrgs and Workspaces (org: workspace slugs). Name the org in each call:"
      : "\n\nOrgs and Workspaces (org: workspace slugs):"
  const total = orgs.reduce((sum, org) => sum + org.workspaces.length, 0)
  const more = (orgsLeft: number, workspacesLeft: number) =>
    `\n[and ${[
      orgsLeft > 0 ? `${orgsLeft} more orgs` : "",
      workspacesLeft > 0 ? `${workspacesLeft} more Workspaces` : "",
    ]
      .filter(Boolean)
      .join(", ")}: call list_workspaces]`
  // Room for the longest possible "more" line.
  const limit = room - more(orgs.length, total).length
  let used = header.length

  const lines: Array<{ prefix: string; shown: string[]; all: string[] }> = []
  for (const org of orgs) {
    const prefix = `\n- ${org.slug}:`
    const empty = org.workspaces.length === 0 ? " (no Workspaces)" : ""
    if (used + prefix.length + empty.length > limit) break
    used += prefix.length + empty.length
    lines.push({ prefix: prefix + empty, shown: [], all: [...org.workspaces] })
  }
  const open = new Set(lines.filter((line) => line.all.length > 0))
  while (open.size > 0) {
    for (const line of [...open]) {
      const next = line.all[line.shown.length]
      const part = `${line.shown.length === 0 ? " " : ", "}${next}`
      if (next === undefined || used + part.length > limit) {
        open.delete(line)
        continue
      }
      used += part.length
      line.shown.push(next)
      if (line.shown.length === line.all.length) open.delete(line)
    }
  }

  const shown = lines.reduce((sum, line) => sum + line.shown.length, 0)
  const body = lines
    .map((line) =>
      line.shown.length > 0
        ? `${line.prefix} ${line.shown.join(", ")}`
        : line.prefix,
    )
    .join("")
  const complete = lines.length === orgs.length && shown === total
  return {
    text: `${header}${body}${complete ? "" : more(orgs.length - lines.length, total - shown)}`,
    complete,
  }
}

/** The texts for the principal of the current request. */
export async function loadConnectionText(): Promise<ConnectionText> {
  const orgs = await listToolOrgs()
  return buildConnectionText(await Promise.all(orgs.map(loadOrgSources)))
}
