import { HttpResponse, http } from "msw"

/** True for a request to this path of the Microsoft Teams connector routes. */
export const teamsPath =
  (path: string) =>
  ({ request }: { request: Request }) =>
    new URL(request.url).pathname.endsWith(`/api/v1/connectors/teams${path}`)

const STORE = "5c1f0a52-3a0e-4d0b-9f0c-6a1f2b3c4d5e"
const OPERATIONS = "8d2e1b63-4b1f-4e1c-8a1d-7b2a3c4d5e6f"

/** The first story team is connected. The second one is not connected yet. */
export const TEAMS_STORY_TEAMS = [
  { id: STORE, name: "Web shop", isBound: true },
  { id: OPERATIONS, name: "Operations", isBound: false },
]

export const TEAMS_STORY_CHANNELS = [
  { id: "19:shopGeneral@thread.tacv2", name: "General", isPrivate: false },
  { id: "19:shopPlans@thread.tacv2", name: "Plans", isPrivate: false },
  { id: "19:shopPayments@thread.tacv2", name: "Payments", isPrivate: true },
]

const OPERATIONS_CHANNELS = [
  { id: "19:opsGeneral@thread.tacv2", name: "On-call", isPrivate: false },
]

export const teamsSetupHandler = (isConfigured = true) =>
  http.get(teamsPath("/setup"), () => HttpResponse.json({ isConfigured }))

/** The teams and their channels. A connected team stays connected. */
export const teamsListHandlers = (teams = TEAMS_STORY_TEAMS) => {
  const bound = new Set(
    teams.filter(({ isBound }) => isBound).map(({ id }) => id),
  )
  return [
    http.get(teamsPath("/teams"), () =>
      HttpResponse.json({
        teams: teams.map((team) => ({ ...team, isBound: bound.has(team.id) })),
      }),
    ),
    http.post(teamsPath("/teams"), async ({ request }) => {
      const { teamId } = (await request.json()) as { teamId: string }
      bound.add(teamId)
      return new HttpResponse(null, { status: 204 })
    }),
    http.get(teamsPath("/channels"), ({ request }) =>
      HttpResponse.json({
        channels:
          new URL(request.url).searchParams.get("teamId") === STORE
            ? TEAMS_STORY_CHANNELS
            : OPERATIONS_CHANNELS,
      }),
    ),
  ]
}
