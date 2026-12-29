import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { SnykSourceScope } from "../../domain/workspace-sources/providers/snyk.js"
import { syncSourceItems } from "../../domain/workspace-sources/sync-items.js"
import {
  getSnykConnection,
  getSnykConnectionConfig,
  markSnykConnectionRevoked,
  saveSnykSyncProblems,
} from "../../models/snyk-connector.js"
import { scrubForModel } from "../../retrieval/services/scrubForModel.js"
import { acceptedRisks, needsPolicies } from "./accepted-risks.js"
import {
  getSnykOrganization,
  getSnykProjectIgnores,
  getSnykProjects,
  listSnykIgnorePolicies,
  listSnykIgnoredIssues,
  SnykForbiddenError,
  SnykListTooLongError,
  SnykRateLimitedError,
  SnykReadError,
  SnykUnauthorizedError,
} from "./client.js"
import { snykProjectFiles, snykProjectRoot } from "./converter.js"

/** The key of a project in the sync state. */
const projectKey = (project: { organization: string; id: string }) =>
  `${project.organization}/${project.id}`

/**
 * What a person reads when a sync cannot read a project. An error of the
 * client names the read, and it holds no text of Snyk.
 */
function problemOf(error: unknown): string {
  if (error instanceof SnykForbiddenError)
    return `Snyk refuses the ${error.what} of this project. Check the permissions of the token and the plan of the organization.`
  if (error instanceof SnykListTooLongError)
    return `The list of the ${error.what} is too long for one sync.`
  const cause =
    error instanceof SnykReadError || error instanceof SnykRateLimitedError
      ? error.message
      : "The sync of this project failed"
  return `${cause}. ctxpipe keeps the last copy and tries again at the next sync.`
}

/** The result of `load` for each key, read one time in a sync. */
function once<T>(load: (key: string) => Promise<T>) {
  const loaded = new Map<string, Promise<T>>()
  return (key: string) => {
    const value = loaded.get(key) ?? load(key)
    loaded.set(key, value)
    return value
  }
}

/**
 * The Snyk adapter of the Workspace sources sync (ADR-096). It writes the
 * accepted risks of each selected project under
 * `snyk/projects/<organization>/<id>/`.
 *
 * The requests of a sync: two for each organization (its name, and up to 100
 * projects), one for the ignored issues of each project, one for the ignores
 * of a project that has such an issue, and the policies of an organization
 * one time, when a Snyk Code issue needs them.
 *
 * A project changes its files only after each of its reads is complete.
 */
export const snykSourceAdapter: SourceAdapter<SnykSourceScope> = {
  provider: "snyk",
  managedPaths: (scope) => scope.projects.map(snykProjectRoot),
  async fetch({ orgId, connectionId, scopes, env, existing }) {
    const projects = [
      ...new Map(
        scopes.flatMap((scope) =>
          scope.projects.map(
            (project) => [projectKey(project), project] as const,
          ),
        ),
      ).values(),
    ]
    const connection = await getSnykConnection(orgId, connectionId, env)
    if (!connection) throw new Error("The Snyk connection does not exist")
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return { files: [], keepPaths: projects.map(snykProjectRoot) }

    const organizationOf = once((id) => getSnykOrganization(connection, id))
    const projectsOf = once((organization) =>
      getSnykProjects(
        connection,
        organization,
        projects.flatMap((project) =>
          project.organization === organization ? [project.id] : [],
        ),
      ),
    )
    const policiesOf = once((id) => listSnykIgnorePolicies(connection, id))
    // One clock for the sync, so that each file agrees on what ended.
    const now = new Date()
    const problems: Record<string, string> = {}
    // After Snyk limits one read for minutes, it limits the next ones too.
    let limited: SnykRateLimitedError | undefined

    const result = await syncSourceItems({
      provider: "snyk",
      orgId,
      connectionId,
      items: projects.map((project) => ({
        ...project,
        key: projectKey(project),
        root: snykProjectRoot(project),
      })),
      skip: ({ key }) => {
        if (limited) problems[key] = problemOf(limited)
        return limited !== undefined
      },
      sourceSync: connection.sourceSync,
      // `problems` holds the result of the last sync, also of "Sync now". A
      // count of tries has no use, because the source never stops its sync.
      countFailures: false,
      existing,
      read: async ({ key, id, organization: organizationId }) => {
        try {
          const project = (await projectsOf(organizationId)).get(id)
          const organization = project && (await organizationOf(organizationId))
          if (!project || !organization || organization === "not_found") {
            problems[key] =
              "Snyk does not have this project any more, or the token cannot read it. Remove it from the source, or give the token access to it."
            return { missing: problems[key] }
          }
          const issues = await listSnykIgnoredIssues(
            connection,
            organizationId,
            id,
          )
          const ignores = issues.length
            ? await getSnykProjectIgnores(connection, organizationId, id)
            : new Map<string, never>()
          const policies = issues.some((issue) =>
            needsPolicies(issue, ignores, now),
          )
            ? await policiesOf(organizationId)
            : new Map<string, never>()
          const { accepted, ...counts } = acceptedRisks({
            issues,
            ignores,
            policies,
            now,
          })
          // The scrubber reads each full text before the converter cuts it. It
          // finds secrets that the rules of the converter do not know. When it
          // fails, the project keeps its last copy.
          const clean = await scrubForModel({ organization, project, accepted })
          return {
            files: snykProjectFiles({
              region: connection.region,
              organization: { ...clean.organization, id: organizationId },
              project: { ...clean.project, id },
              accepted: clean.accepted,
              ...counts,
            }),
          }
        } catch (error) {
          if (error instanceof SnykRateLimitedError) limited = error
          if (!(error instanceof SnykUnauthorizedError))
            problems[key] = problemOf(error)
          throw error
        }
      },
      isRevoked: (error) => error instanceof SnykUnauthorizedError,
      markRevoked: () => markSnykConnectionRevoked(connection),
    })
    await saveSnykSyncProblems(connection, problems)
    // An `out_of_access` source does not sync again, and then an acceptance
    // of another project would stay after its end. So the source stays `ok`,
    // and `syncStatus` shows the problem.
    return { ...result, unreachable: [] }
  },
  async syncStatus({ orgId, connectionId, scope }) {
    const config = await getSnykConnectionConfig(orgId, connectionId)
    if (config?.status === "revoked")
      return {
        status: "out_of_access",
        detail:
          "Snyk does not accept the token of this connection any more. Reconnect Snyk on the Connectors page.",
      }
    const problems = scope.projects.flatMap((project) => {
      const problem = config?.syncProblems?.[projectKey(project)]
      return problem ? [`${project.name}: ${problem}`] : []
    })
    return problems.length
      ? { status: "out_of_access", detail: problems.join(" ") }
      : null
  },
}
