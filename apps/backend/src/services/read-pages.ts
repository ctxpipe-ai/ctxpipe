import { log } from "../observability/logger.js"

export type Page<T> = {
  nodes: T[]
  pageInfo: { hasNextPage: boolean; endCursor: string | null }
}

/**
 * The nodes of a GraphQL connection of `provider`, page by page from a null
 * cursor, up to `limit` nodes or 50 pages. A page can also be `not_found`,
 * which is then the answer. A repeated cursor, a missing one, and the page cap
 * are errors: a partial list must not look like a complete one (a missing item
 * is a delete).
 */
export async function readPages<T>(
  provider: string,
  readPage: (after: string | null) => Promise<Page<T>>,
  limit?: number,
): Promise<T[]>
export async function readPages<T>(
  provider: string,
  readPage: (after: string | null) => Promise<Page<T> | "not_found">,
  limit?: number,
): Promise<T[] | "not_found">
export async function readPages<T>(
  provider: string,
  readPage: (after: string | null) => Promise<Page<T> | "not_found">,
  limit = Number.POSITIVE_INFINITY,
): Promise<T[] | "not_found"> {
  const maxPages = 50
  const nodes: T[] = []
  const seen = new Set<string>()
  let after: string | null = null
  for (let pages = 0; pages < maxPages; pages += 1) {
    const page: Page<T> | "not_found" = await readPage(after)
    if (page === "not_found") return page
    nodes.push(...page.nodes)
    if (!page.pageInfo.hasNextPage || nodes.length >= limit)
      return nodes.slice(0, limit)
    after = page.pageInfo.endCursor
    if (after === null)
      throw new Error(`${provider} gave no page cursor for the next page`)
    if (seen.has(after))
      throw new Error(`${provider} gave the same page cursor two times`)
    seen.add(after)
  }
  log.warn({
    step: "connector.read.page_cap",
    message: "A provider read hit the page cap",
    provider,
    maxPages,
  })
  throw new Error(`${provider} has more than ${maxPages} pages in one read`)
}
