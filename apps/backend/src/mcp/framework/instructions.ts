import { isValidSlug } from "../../domain/workspaces/slug.js"
import { DOCS_URL } from "../../lib/docs-url.js"
import { mapPool } from "../../lib/mapPool.js"
import {
  CONTENT_KINDS,
  loadOrgContent,
  type OrgContent,
  type SearchableContent,
} from "./searchable-content.js"
import { listToolOrgs } from "./tool-org.js"
import {
  GENERAL_SEARCHABLE,
  NAMES_RULE,
  SCOPE_RULE,
  START_RULE,
  withCallOrg,
} from "./tool-registry.js"

/** Total limit for the server instructions (ADR-051 §5). */
export const INSTRUCTIONS_MAX_CHARS = 2_048
/** Some clients keep only the start; it names the products and the rule. */
export const INSTRUCTIONS_HEAD_CHARS = 512

/**
 * When to start with ctxpipe, then the model "ask, open, follow" (ADR-051
 * section 12). The first three lines are inside the first 512 characters.
 */
export const INSTRUCTION_RULES = [
  // First, so that a client that cuts the text keeps it with the names.
  NAMES_RULE,
  START_RULE,
  SCOPE_RULE,
  "You get what local files do not give: the links between an issue, its pull request and its discussion.",
  "How:",
  "1. search_knowledge with a short question or the key terms gives hits with the full passages that match. A question that spans sources needs several searches.",
  "2. read_file opens the rest of a long unit, or a linked item (several refs in one call).",
  "3. Each result lists its linked items, with the reason of each link. follow_links finds more.",
  "4. search_code finds code in the linked repositories.",
  "5. file_history gives the pull requests and the discussion behind a file. Use it before you change the file.",
  "Read the code of the repository that you have open with your own tools, because ctxpipe serves the default branch. Its issues, pull requests, discussions and decisions are here.",
  "Send independent calls in parallel. Cite the refs that you used.",
  `How to use ctxpipe: ${DOCS_URL}/llms.txt`,
].join("\n")

/** The texts of one connection: they name the content that it can search. */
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

/** The products of `content`, for example `GitHub pull requests and issues`. */
function productLabels(
  content: readonly SearchableContent[],
): Array<{ product: string; label: string }> {
  const held = new Set(content.map((item) => item.kind))
  const kinds = CONTENT_KINDS.filter((kind) => held.has(kind))
  return [...new Set(kinds.map((kind) => kind.product))].map((product) => ({
    product,
    label: `${product} ${joined([
      ...new Set(
        kinds.flatMap((kind) =>
          kind.product === product ? [kind.content] : [],
        ),
      ),
    ])}`,
  }))
}

/** A product with its scopes: the names after a word, and a count. */
type Product = {
  label: string
  word: string
  names: string[]
  count: string
}

function productsOf(content: readonly SearchableContent[]): Product[] {
  return productLabels(content).flatMap(({ product, label }) => {
    const own = content.filter(({ kind }) => kind.product === product)
    // Each folder name stays with its kind: `other issues (jira)`.
    if (product === "other")
      return CONTENT_KINDS.flatMap((kind) => {
        const items = own.filter((item) => item.kind === kind)
        return items.length > 0
          ? {
              label: `other ${kind.content}`,
              word: "",
              names: safeNames(items.map(({ scope }) => scope)),
              count: "",
            }
          : []
      })
    const named = own.filter(({ kind }) => kind.names !== undefined)
    // The pull requests and the issues of a repository count one time.
    const counted = own.filter(({ kind, scope }) => kind.count && scope)
    const { size } = new Set(counted.map(({ scope }) => scope))
    const [one, many] = counted[0]?.kind.count ?? []
    return {
      label,
      word: named[0]?.kind.names ?? "",
      names: safeNames(named.map(({ scope }) => scope)),
      count: size > 0 ? `${size} ${size === 1 ? one : many}` : "",
    }
  })
}

/** For example `Linear issues (teams ENG, OPS and 3 more)`. */
function productPhrase(
  { label, word, names, count }: Product,
  maxNames: number,
): string {
  if (maxNames === 0) return label
  const more = names.length - maxNames
  const shown = [
    names.length > 0
      ? `${word}${names.slice(0, maxNames).join(", ")}${more > 0 ? ` and ${more} more` : ""}`
      : "",
    count,
  ].filter(Boolean)
  return shown.length > 0 ? `${label} (${shown.join("; ")})` : label
}

type NamedOrg = {
  slug: string
  content: SearchableContent[]
  products: Product[]
}

/**
 * The sentence that says what a search reads, at most `maxChars`: for each
 * org, its products with their scopes. A long list first loses scope names,
 * then the scopes, then the kinds of content. It loses the split by org only
 * when each form of that split is longer than `maxChars`; the org
 * list of the instructions still gives it. It always names each product.
 */
function searchableSentence(
  orgs: readonly NamedOrg[],
  maxChars: number,
): string {
  for (const maxNames of [20, 8, 4, 2, 1, 0]) {
    const sentence = `Search the ${orgs
      .map(
        ({ slug, products }) =>
          `${joined(products.map((item) => productPhrase(item, maxNames)))} of ${slug}`,
      )
      .join("; the ")}.`
    if (sentence.length <= maxChars) return sentence
  }
  // The orgs with the same products share one entry. When the slugs are short
  // and the products differ, one entry for each product is shorter.
  const bySet = new Map<string, string[]>()
  const byProduct = new Map<string, string[]>()
  const add = (map: Map<string, string[]>, key: string, slug: string) =>
    map.set(key, [...(map.get(key) ?? []), slug])
  for (const { slug, content } of orgs) {
    add(bySet, productNames(content), slug)
    for (const { product } of productLabels(content))
      add(byProduct, product, slug)
  }
  for (const sentence of [
    `Search the content of ${[...bySet]
      .map(([products, slugs]) => `${slugs.join(", ")} (${products})`)
      .join("; ")}.`,
    `Search the content of these orgs: ${[...byProduct]
      .map(([product, slugs]) => `${product} (${slugs.join(", ")})`)
      .join("; ")}.`,
  ])
    if (sentence.length <= maxChars) return sentence
  const every = productLabels(orgs.flatMap(({ content }) => content))
  const labels = `Search the ${joined(every.map(({ label }) => label))} of ${orgs.length} orgs.`
  return labels.length <= maxChars
    ? labels
    : `Search the content of ${orgs.length} orgs (${productNames(orgs.flatMap(({ content }) => content))}).`
}

/** For example `Linear, Slack`; empty for no content. */
const productNames = (content: readonly SearchableContent[]) =>
  productLabels(content)
    .map(({ product }) => product)
    .join(", ")

/** `slug (Linear, Slack)`, or the slug alone. */
function withProducts(
  slug: string,
  content: readonly SearchableContent[],
): string {
  const products = productNames(content)
  return products ? `${slug} (${products})` : slug
}

/**
 * The texts for `orgs`. The instructions are the sources, the rules, then
 * each org with its Workspaces, under 2,048 characters. Only slugs that pass
 * `isValidSlug` go in: a slug is text that a user chose.
 */
export function buildConnectionText(
  orgs: readonly OrgContent[],
): ConnectionText {
  const valid = orgs
    .filter((org) => isValidSlug(org.slug))
    .map((org) => {
      const workspaces = org.workspaces.filter(({ slug }) => isValidSlug(slug))
      const content = workspaces.flatMap((workspace) => workspace.content)
      return { ...org, workspaces, content, products: productsOf(content) }
    })
  if (valid.length === 0) return GENERAL_CONNECTION_TEXT
  const held = valid.filter(({ products }) => products.length > 0)
  const text =
    held.length > 0
      ? connectionText(
          // All the room that the rest of the `search_knowledge` description
          // (870 characters) leaves under 2,048.
          searchableSentence(held, 1_177),
          // Room for the first three rules in the head: a client that cuts
          // the text must not keep "start here" and lose the scope rule.
          searchableSentence(held, 217),
        )
      : valid.every(({ known }) => known)
        ? connectionText(
            "No source has content to search yet. list_workspaces shows the state of each source.",
          )
        : GENERAL_CONNECTION_TEXT
  const room = INSTRUCTIONS_MAX_CHARS - 1 - text.instructions.length
  const name = (org: { slug: string; known: boolean }) =>
    org.known ? org.slug : `${org.slug} (sources not known now)`
  // The products of each Workspace help to choose one. A list that does not
  // fit gives the products of each org instead, so that more slugs stay.
  const full = orgList(
    valid.map((org) => ({
      name: name(org),
      workspaces: org.workspaces.map(({ slug, content }) =>
        withProducts(slug, content),
      ),
    })),
    room,
  )
  const list = full.complete
    ? full
    : orgList(
        valid.map((org) => ({
          name: withProducts(name(org), org.content),
          workspaces: org.workspaces.map(({ slug }) => slug),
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
  orgs: ReadonlyArray<{ name: string; workspaces: readonly string[] }>,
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
    const prefix = `\n- ${org.name}:`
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

/**
 * The texts for the principal of the current request. The load counts as one
 * call in the limit of the principal, because it reads the knowledge store.
 */
export function loadConnectionText(): Promise<ConnectionText> {
  return withCallOrg(undefined, async () => {
    const orgs = await listToolOrgs()
    // A client waits for this text when it connects: 2 s for all orgs. A few
    // at a time, so that one call does not start a read for each org at once.
    const signal = AbortSignal.timeout(2_000)
    return buildConnectionText(
      await mapPool(orgs, 4, (org) => loadOrgContent(org, signal)),
    )
  })
}
