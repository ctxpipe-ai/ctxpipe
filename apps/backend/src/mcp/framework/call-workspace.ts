import { and, asc, eq, sql } from "drizzle-orm"

import { withOrgDbContext } from "../../db/client.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { workspaceRevisionSchema } from "../../domain/workspaces/revision.js"
import { isValidSlug } from "../../domain/workspaces/slug.js"
import { normalizeWorkspaceRepositoryUrl } from "../../domain/workspaces/slug.js"
import { listServedRepositoryPins } from "../../models/workspace-source-state.js"
import { RepositoryHandles } from "./repository-handles.js"
import { McpToolError, workspaceNotFound } from "./tool-errors.js"
import type { CallOrg } from "./tool-org.js"

/** The branch and SHA that a response serves (ADR-051 §5). */
export type Served = { branch: string; sha: string }

export type CallWorkspace = {
  id: string
  slug: string
  title: string
  /** Null until the first projection is published. */
  served: Served | null
  /**
   * The main-era knowledge files that the knowledge plane does not serve (ADR-053,
   * CTX-1715). 0 when ctxpipe has not counted them.
   */
  legacyKnowledgeFiles: number
}

/** The columns of a Workspace that tell its served revision. */
export const servedColumns = {
  activeRevision: workspaces.activeRevision,
  activeProjectionSha: workspaces.activeProjectionSha,
  desiredDefaultBranch: workspaces.desiredDefaultBranch,
}

/** The served revision of a Workspace, or null before the first one. */
export function servedRevision(
  row: Pick<typeof workspaces.$inferSelect, keyof typeof servedColumns>,
): Served | null {
  const revision = workspaceRevisionSchema.safeParse(row.activeRevision)
  if (revision.success)
    return { branch: revision.data.defaultBranch, sha: revision.data.sha }
  return row.activeProjectionSha && row.desiredDefaultBranch
    ? { branch: row.desiredDefaultBranch, sha: row.activeProjectionSha }
    : null
}

/**
 * The Workspace that the `workspace` argument names, in the org of the call.
 * The query runs under the RLS context of that org, so a Workspace of
 * another org and an unknown Workspace give the same error.
 */
export async function resolveCallWorkspace(
  org: CallOrg,
  slug: string,
): Promise<CallWorkspace> {
  const wanted = slug.trim().toLowerCase()
  if (!isValidSlug(wanted)) throw await workspaceNotFoundIn(org, slug)
  const [row] = await withOrgDbContext(org.id, (db) =>
    db
      .select({
        id: workspaces.id,
        slug: workspaces.slug,
        displayName: workspaces.displayName,
        ...servedColumns,
        legacyKnowledgeFiles: workspaces.legacyKnowledgeFiles,
      })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.orgId, org.id),
          sql`lower(${workspaces.slug}) = ${wanted}`,
        ),
      )
      .limit(1),
  )
  if (!row) throw await workspaceNotFoundIn(org, slug)
  return {
    id: row.id,
    slug: row.slug,
    title: row.displayName,
    served: servedRevision(row),
    legacyKnowledgeFiles: row.legacyKnowledgeFiles ?? 0,
  }
}

/**
 * Names for an error text: at most 20, then the count of the others with
 * `hint`, the call that lists them all.
 */
export function capList(names: readonly string[], hint: string): string {
  const more = names.length - 20
  return `${names.slice(0, 20).join(", ")}${more > 0 ? ` and ${more} more (${hint})` : ""}`
}

/** The Workspace slugs for an error text. */
function validValues(slugs: readonly string[]): string {
  return `Valid values: ${capList(slugs, "call list_workspaces")}.`
}

/**
 * `workspace_not_found` with the slugs that the call can use. The org of the
 * call is already authorized, so its own slugs tell nothing new.
 */
async function workspaceNotFoundIn(
  org: CallOrg,
  slug: string,
): Promise<McpToolError> {
  const error = workspaceNotFound(org.slug, slug)
  const slugs = await listOrgWorkspaceSlugs(org)
  if (slugs.length === 0) return error
  return new McpToolError(error.code, `${error.message} ${validValues(slugs)}`)
}

/**
 * The Workspace of a call whose `workspace` argument is optional. With no
 * slug, the only Workspace of the org is the Workspace of the call. When the
 * org has more than one Workspace, the call must name one: the error gives
 * the valid slugs, and the call does not guess.
 */
export async function resolveCallWorkspaceOrOnly(
  org: CallOrg,
  slug: string | undefined,
): Promise<CallWorkspace> {
  if (slug !== undefined) return resolveCallWorkspace(org, slug)
  const slugs = await listOrgWorkspaceSlugs(org)
  const [only] = slugs
  if (only !== undefined && slugs.length === 1) {
    return resolveCallWorkspace(org, only)
  }
  throw new McpToolError(
    "invalid_argument",
    slugs.length === 0
      ? `Org "${org.slug}" has no Workspace. Call list_workspaces.`
      : `This call needs workspace. ${validValues(slugs)}`,
  )
}

/** The served revision, or `workspace_not_ready` (retryable) before the first one. */
export function requireServed(workspace: CallWorkspace): Served {
  if (workspace.served) return workspace.served
  throw new McpToolError(
    "workspace_not_ready",
    `Workspace "${workspace.slug}" has no published revision yet. Try again in a few minutes.`,
  )
}

/** Workspace slugs of one org, in slug order. */
async function listOrgWorkspaceSlugs(org: CallOrg): Promise<string[]> {
  const rows = await withOrgDbContext(org.id, (db) =>
    db
      .select({ slug: workspaces.slug })
      .from(workspaces)
      .where(eq(workspaces.orgId, org.id))
      .orderBy(asc(workspaces.slug)),
  )
  return rows.map((row) => row.slug)
}

/**
 * Every repository link of the org: the Workspace and the git URL, oldest
 * first. The GitHub sources of `.ctxpipe/sources.yaml` link repositories; the
 * pinned state of their `workspace_sources` rows lists them (ADR-050). MCP
 * serves only the links of `ok` sources. With `workspaceId`, only the links
 * of that Workspace.
 *
 * A stored URL is normalized. One that a second normalization changes names
 * a repository such as `shop.git`, and its handle is the handle of `shop`.
 * When the org links `shop` too, that link is left out, so it cannot give
 * access to `shop`.
 */
export async function listOrgRepositoryLinks(
  org: CallOrg,
  workspaceId?: string,
): Promise<Array<{ workspaceId: string; gitUrl: string }>> {
  const pins = await withOrgDbContext(org.id, (db) =>
    listServedRepositoryPins(db, { orgId: org.id }),
  )
  const urls = new Set(pins.map((pin) => pin.gitUrl))
  return pins
    .filter((pin) => !workspaceId || pin.workspaceId === workspaceId)
    .filter(({ gitUrl }) => {
      const normalized = normalizeWorkspaceRepositoryUrl(gitUrl)
      return normalized === gitUrl || !urls.has(normalized)
    })
    .map(({ workspaceId, gitUrl }) => ({ workspaceId, gitUrl }))
}

/** Git URLs of the repository links of the org, or of one Workspace. */
export async function listOrgRepositoryUrls(
  org: CallOrg,
  workspaceId?: string,
): Promise<string[]> {
  return (await listOrgRepositoryLinks(org, workspaceId)).map(
    (link) => link.gitUrl,
  )
}

/**
 * Handles for every repository that a Workspace of the org links. Handles
 * are unique in the org, so a ref from one Workspace is valid in another
 * Workspace that links the same repository.
 */
export async function loadOrgRepositoryHandles(
  org: CallOrg,
): Promise<RepositoryHandles> {
  return RepositoryHandles.from(await listOrgRepositoryUrls(org))
}

/**
 * The handles of the links of one Workspace, from the org-level `handles`,
 * and their stored URLs (`linkedUrls`). `file_history` compares the URLs,
 * because a handle drops a `.git` that is a part of the stored name.
 * `invalid` is true when a stored URL has no handle, because it does not
 * parse as a git address; the URL is left out and never echoed.
 */
export function workspaceLinkHandles(
  handles: RepositoryHandles,
  links: ReadonlyArray<{ gitUrl: string }>,
): { linked: Set<string>; linkedUrls: Set<string>; invalid: boolean } {
  const linked = new Set<string>()
  const linkedUrls = new Set<string>()
  let invalid = false
  for (const link of links) {
    try {
      linked.add(handles.resolve(link.gitUrl).handle)
      linkedUrls.add(link.gitUrl)
    } catch (error) {
      if (!(error instanceof McpToolError)) throw error
      invalid = true
    }
  }
  return { linked, linkedUrls, invalid }
}

/** The org-level handles, and the handles that one Workspace links. */
export async function loadWorkspaceHandles(
  org: CallOrg,
  workspaceId: string,
): Promise<{
  handles: RepositoryHandles
  linked: Set<string>
  linkedUrls: Set<string>
  invalid: boolean
}> {
  const links = await listOrgRepositoryLinks(org)
  const handles = RepositoryHandles.from(links.map((link) => link.gitUrl))
  return {
    handles,
    ...workspaceLinkHandles(
      handles,
      links.filter((link) => link.workspaceId === workspaceId),
    ),
  }
}
