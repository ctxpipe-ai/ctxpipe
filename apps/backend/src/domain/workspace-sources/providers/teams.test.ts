import { describe, expect, it } from "vitest"

import { PLANS, SECRET_CHANNEL, SHOP_TEAM } from "../../../test/teams.js"
import { teamsSourceScope, teamsSourceScopeSchema } from "./teams.js"

const team = {
  id: SHOP_TEAM,
  name: "Web Shop",
  channels: [{ id: PLANS, name: "Plans" }],
}
const problems = (scope: unknown) =>
  teamsSourceScopeSchema
    .safeParse(scope)
    .error?.issues.map(({ message }) => message)

describe("teamsSourceScope", () => {
  it("accepts channels of teams, and counts them", () => {
    const scope = teamsSourceScopeSchema.parse({ teams: [team] })
    expect(teamsSourceScope.summarize(scope)).toBe("1 Teams channel")
    const two = {
      ...team,
      channels: [...team.channels, { id: SECRET_CHANNEL, name: "Secret" }],
    }
    expect(teamsSourceScope.summarize({ teams: [two] })).toBe(
      "2 Teams channels",
    )
  })

  it.each([
    ["no team", { teams: [] }, "Select at least one Teams channel"],
    [
      "a team with no channel",
      { teams: [{ ...team, channels: [] }] },
      "Select at least one channel of each team",
    ],
    [
      "a team id that is a path",
      { teams: [{ ...team, id: "../../x" }] },
      "Use the id of a team of Microsoft Teams",
    ],
    [
      "a channel id that is a path",
      {
        teams: [
          { ...team, channels: [{ id: "19:../x@thread.tacv2", name: "x" }] },
        ],
      },
      "Use the id of a Teams channel",
    ],
    [
      "a private chat",
      {
        teams: [
          { ...team, channels: [{ id: "19:a_b@unq.gbl.spaces", name: "x" }] },
        ],
      },
      "Use the id of a Teams channel",
    ],
    [
      "one channel in two teams",
      {
        teams: [team, { ...team, id: "11111111-2222-4333-8444-000000000009" }],
      },
      "List each channel one time",
    ],
    ["one team two times", { teams: [team, team] }, "List each team one time"],
  ])("refuses %s", (_, scope, message) => {
    expect(problems(scope)).toContain(message)
  })
})
