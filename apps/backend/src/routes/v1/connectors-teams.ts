import { createRoute, z } from "@hono/zod-openapi"

import { resumeConnectionSources } from "../../domain/workspace-sources/recheck-access.js"
import {
  bindMicrosoftTeam,
  getMicrosoftConnection,
} from "../../models/microsoft-connector.js"
import { MicrosoftRevokedError } from "../../services/microsoft-entra/oauth.js"
import { MicrosoftGraphError } from "../../services/microsoft-graph/request.js"
import {
  listOwnedTeams,
  listTeamsChannels,
  readTeamToBind,
  teamsPersonGraph,
  teamsProvider,
} from "../../services/teams/client.js"
import { TEAMS_NEEDS_RECONNECT } from "../../services/teams/source-adapter.js"
import {
  microsoftConnectorRoutes,
  microsoftOauthCallbackRoutes,
} from "./connectors-microsoft.js"

const error = (description: string) => ({
  content: {
    "application/json": { schema: z.object({ error: z.string() }) },
  },
  description,
})
const UNKNOWN_CONNECTION = "Unknown Microsoft Teams connection"

const teamsRoute = createRoute({
  method: "get",
  path: "/teams",
  request: { query: z.object({ connectionId: z.string().min(1) }) },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            teams: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                isBound: z.boolean(),
              }),
            ),
          }),
        },
      },
      description:
        "The teams that are bound to the connection, and the teams that the connected person owns",
    },
    400: error("The connection cannot read this"),
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
    502: error("Microsoft does not answer"),
  },
})

const bindRoute = createRoute({
  method: "post",
  path: "/teams",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            connectionId: z.string().min(1),
            teamId: z.guid(),
          }),
        },
      },
    },
  },
  responses: {
    204: { description: "The team is bound to this organization" },
    400: error("The connection cannot read this"),
    401: error("Unauthorized"),
    403: error("The connected person does not own the team"),
    404: error(UNKNOWN_CONNECTION),
    409: error("Another connection has the team"),
    502: error("Microsoft does not answer"),
  },
})

const channelsRoute = createRoute({
  method: "get",
  path: "/channels",
  request: {
    query: z.object({ connectionId: z.string().min(1), teamId: z.guid() }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.object({
            channels: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                isPrivate: z.boolean(),
              }),
            ),
          }),
        },
      },
      description: "The channels of a bound team that the person can open",
    },
    400: error("The connection cannot read this"),
    401: error("Unauthorized"),
    404: error(UNKNOWN_CONNECTION),
    502: error("Microsoft does not answer"),
  },
})

/** What a person can do about an error of Microsoft. */
function graphProblem(caught: unknown): { error: string; status: 400 | 502 } {
  if (caught instanceof MicrosoftRevokedError)
    return {
      error: TEAMS_NEEDS_RECONNECT,
      status: 400,
    }
  if (!(caught instanceof MicrosoftGraphError)) throw caught
  if (caught.isNoAccess)
    return {
      error:
        "The connected account cannot open this in Microsoft Teams. Check that the account can use Teams, or connect another account.",
      status: 400,
    }
  return {
    error: caught.isRateLimit
      ? "Microsoft limits the requests of this account now. Try again in a few minutes."
      : "Microsoft Teams does not answer now. Try again in a few minutes.",
    status: 502,
  }
}

/**
 * Org-admin routes of the Microsoft Teams connector (ADR-091). A connection
 * holds the sign-in of one person. The person binds the teams that they own,
 * and each Workspace selects channels of these teams.
 */
export const teamsConnectorRoutes = microsoftConnectorRoutes(teamsProvider)
  .openapi(teamsRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const { connectionId } = c.req.valid("query")
    const connection = await getMicrosoftConnection(
      { type: "teams", orgId, connectionId },
      env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    const bound = connection.teams ?? []
    try {
      const owned = await listOwnedTeams(
        teamsPersonGraph(connection, env, { isInteractive: true }),
      )
      return c.json(
        {
          teams: [
            ...bound.map(({ id, name }) => ({ id, name, isBound: true })),
            ...owned
              .filter(({ id }) => !bound.some((team) => team.id === id))
              .map((team) => ({ ...team, isBound: false })),
          ],
        },
        200,
      )
    } catch (caught) {
      const { error, status } = graphProblem(caught)
      return c.json({ error }, status)
    }
  })
  .openapi(bindRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const { connectionId, teamId } = c.req.valid("json")
    const connection = await getMicrosoftConnection(
      { type: "teams", orgId, connectionId },
      env,
    )
    if (!connection) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    const { tenantId, accountId } = connection
    try {
      const graph = teamsPersonGraph(connection, env, { isInteractive: true })
      // The proof: Microsoft says that the signed-in person owns the team. To
      // be a member of the tenant or of the team is not enough.
      const team = (await listOwnedTeams(graph)).find(
        ({ id }) => id === teamId.toLowerCase(),
      )
      if (!team)
        return c.json(
          {
            error:
              "The connected account is not an owner of this team. An owner of the team must connect it.",
          },
          403,
        )
      const result = await bindMicrosoftTeam(
        { orgId, connectionId },
        await readTeamToBind(graph, team),
        { tenantId, accountId },
      )
      if (result === "taken")
        return c.json(
          {
            error:
              "This team is already connected to ctxpipe through another connection. That connection must be removed first.",
          },
          409,
        )
      if (result === "changed")
        return c.json(
          { error: "The connection changed. Open this step again." },
          400,
        )
    } catch (caught) {
      const { error, status } = graphProblem(caught)
      return c.json({ error }, status)
    }
    // A source of this team can wait for the binding.
    await resumeConnectionSources({
      orgId,
      connectionId,
      provider: "teams",
      env,
    })
    return c.body(null, 204)
  })
  .openapi(channelsRoute, async (c) => {
    const orgId = c.get("orgId")
    if (!orgId) return c.json({ error: "Unauthorized" }, 401)
    const env = c.var.env
    const { connectionId, teamId } = c.req.valid("query")
    const connection = await getMicrosoftConnection(
      { type: "teams", orgId, connectionId },
      env,
    )
    const team = connection?.teams?.find(
      ({ id }) => id === teamId.toLowerCase(),
    )
    if (!connection || !team) return c.json({ error: UNKNOWN_CONNECTION }, 404)
    try {
      const channels = await listTeamsChannels(
        teamsPersonGraph(connection, env, { isInteractive: true }),
        team.id,
      )
      return c.json(
        {
          channels: channels
            .filter(({ isArchived }) => !isArchived)
            .map(({ id, name, isPrivate }) => ({ id, name, isPrivate })),
        },
        200,
      )
    } catch (caught) {
      const { error, status } = graphProblem(caught)
      return c.json({ error }, status)
    }
  })

export const teamsOauthCallbackRoutes =
  microsoftOauthCallbackRoutes(teamsProvider)
