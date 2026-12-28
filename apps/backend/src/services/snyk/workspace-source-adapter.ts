import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { SnykSourceScope } from "../../domain/workspace-sources/providers/snyk.js"
import { syncSourceItems } from "../../domain/workspace-sources/sync-items.js"
import {
  getSnykConnection,
  getSnykConnectionConfig,
  markSnykConnectionRevoked,
} from "../../models/snyk-connector.js"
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
  SnykUnauthorizedError,
} from "./client.js"
import { snykProjectFiles, snykProjectRoot } from "./converter.js"

const failureKey = (projectId: string) => `project:${projectId}`

/** Why a project cannot sync until a person changes something, or null. */
function permanentReason(error: unknown): string | null {
  if (error instanceof SnykForbiddenError)
    return `Snyk refuses the ${error.what} of this project. Check the permissions of the token and the plan of the organization.`
  if (error instanceof SnykListTooLongError)
    return `The list of the ${error.what} is too long for one sync.`
  return null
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
 * accepted risks of each selected project under `snyk/projects/<id>/`.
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
  managedPaths: (scope) => scope.projects.map(({ id }) => snykProjectRoot(id)),
  async fetch({ orgId, connectionId, scopes, env, existing, countFailures }) {
    const projects = [
      ...new Map(
        scopes.flatMap((scope) =>
          scope.projects.map((project) => [project.id, project] as const),
        ),
      ).values(),
    ]
    const connection = await getSnykConnection(orgId, connectionId, env)
    if (!connection) throw new Error("The Snyk connection does not exist")
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return {
        files: [],
        keepPaths: projects.map(({ id }) => snykProjectRoot(id)),
      }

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
    // After Snyk limits one read for minutes, it limits the next ones too.
    let limited = false

    const result = await syncSourceItems({
      provider: "snyk",
      orgId,
      connectionId,
      items: projects.map((project) => ({
        ...project,
        key: failureKey(project.id),
        root: snykProjectRoot(project.id),
      })),
      skip: () => limited,
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async ({ id, organization: organizationId }) => {
        try {
          const project = (await projectsOf(organizationId)).get(id)
          const organization =
            project && (await organizationOf(organizationId))
          if (!project || !organization || organization === "not_found")
            return {
              missing:
                "Snyk does not have this project any more, or the token cannot read it. Remove it from the source, or give the token access to it.",
            }
          const issues = await listSnykIgnoredIssues(
            connection,
            organizationId,
            id,
          )
          const ignores = issues.length
            ? await getSnykProjectIgnores(connection, organizationId, id)
            : new Map<string, never>()
          const policies = issues.some((issue) => needsPolicies(issue, ignores))
            ? await policiesOf(organizationId)
            : []
          return {
            files: snykProjectFiles({
              region: connection.region,
              organization,
              project,
              ...acceptedRisks({ issues, ignores, policies, now }),
            }),
          }
        } catch (error) {
          if (error instanceof SnykRateLimitedError) limited = true
          const missing = permanentReason(error)
          if (missing) return { missing }
          throw error
        }
      },
      isRevoked: (error) => error instanceof SnykUnauthorizedError,
      markRevoked: () => markSnykConnectionRevoked(connection),
    })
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
    const problems = scope.projects.flatMap(({ id, name }) => {
      const failure = config?.sourceSync?.failures[failureKey(id)]
      return failure ? [`${name}: ${failure.detail}`] : []
    })
    return problems.length
      ? { status: "out_of_access", detail: problems.join("; ") }
      : null
  },
}
