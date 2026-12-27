import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import {
  TEAMS_STORY_CHANNELS,
  TEAMS_STORY_TEAMS,
  teamsListHandlers,
  teamsPath,
} from "@/mocks/teams-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { TeamsScopeEditor } from "./teams"

const [shop, operations] = TEAMS_STORY_TEAMS
const [general, plans] = TEAMS_STORY_CHANNELS
const savedScope = {
  teams: [
    {
      id: shop?.id,
      name: "Web shop",
      channels: [{ id: general?.id, name: "General" }],
    },
  ],
}

const meta = preview.meta({
  title: "Components/WorkspaceSources/TeamsScopeEditor",
  component: TeamsScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, ...teamsListHandlers())
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: {
      pattern: "orgIndex",
      orgSlug: "acme",
    } satisfies StoryRouteParams,
  },
  args: {
    orgSlug: "acme",
    provider: "teams",
    connectionId: "con_teams1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * Teams scope editor, where the user chooses the channels in which a mention
 * saves a thread: one channel was selected before, and the user ticked a
 * second one. The other team is not connected yet, so it offers that action.
 */
export const SelectChannels = meta.story({
  args: { initialScope: savedScope },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "Plans" }),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith({
      teams: [
        {
          ...savedScope.teams[0],
          channels: [
            { id: general?.id, name: "General" },
            { id: plans?.id, name: "Plans" },
          ],
        },
      ],
    })
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: "Connect team Operations" }),
      ).toBeVisible(),
    )
  },
})

/**
 * Teams scope editor right after the sign-in of a team owner: no team is
 * connected, so the editor says what to do and that a team belongs to one
 * organization.
 */
export const ConnectFirstTeam = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      ...teamsListHandlers(
        TEAMS_STORY_TEAMS.map((team) => ({ ...team, isBound: false })),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        canvas.getByText(/Connect a team to see its channels/),
      ).toBeVisible(),
    )
  },
})

/**
 * Teams scope editor after the user pressed Connect team for a team that
 * another ctxpipe connection has: an error in that team tells the cause.
 */
export const TeamAlreadyConnected = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.post(teamsPath("/teams"), () =>
        HttpResponse.json(
          {
            error:
              "This team is already connected to ctxpipe through another connection. That connection must be removed first.",
          },
          { status: 409 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("button", { name: "Connect team Operations" }),
    )
    await waitFor(() =>
      expect(canvas.getByText(/through another connection/)).toBeVisible(),
    )
  },
})

/**
 * Teams scope editor of a source whose team the connected account no longer
 * owns: the saved channel stays in the list, so the user can clear it.
 */
export const TeamNotOwned = meta.story({
  args: { initialScope: savedScope },
  beforeEach: ({ msw }) => {
    msw.use(...teamsListHandlers(operations ? [operations] : []))
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    const saved = await canvas.findByRole("checkbox", { name: "General" })
    await expect(saved).toBeChecked()
    await waitFor(() =>
      expect(canvas.getByText(/does not own this team/)).toBeVisible(),
    )
    await expect(args.onChange).not.toHaveBeenCalled()
  },
})

/**
 * Teams scope editor for a Microsoft account that owns no team: a warning
 * tells the user to become an owner or to connect the account of one.
 */
export const NoTeams = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(...teamsListHandlers([]))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("No teams found")).toBeVisible(),
    )
  },
})

/**
 * Teams scope editor when Microsoft no longer accepts the sign-in: the error
 * tells the user to reconnect on the Connectors page. It offers no retry,
 * because a retry cannot help.
 */
export const ReconnectNeeded = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(teamsPath("/teams"), () =>
        HttpResponse.json(
          {
            error:
              "Microsoft does not accept the access of this connection. Reconnect Microsoft Teams on the Connectors page.",
          },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/on the Connectors page/)).toBeVisible(),
    )
    await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
  },
})

/**
 * Teams scope editor when Microsoft limits the requests of the account: the
 * error tells the user to wait, and Retry loads the teams again.
 */
export const LoadFailed = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(teamsPath("/teams"), () =>
        HttpResponse.json(
          {
            error:
              "Microsoft limits the requests of this account now. Try again in a few minutes.",
          },
          { status: 502 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    // The query asks one more time before it shows the error.
    await waitFor(
      () =>
        expect(canvas.getByText(/Try again in a few minutes/)).toBeVisible(),
      { timeout: 10_000 },
    )
    await expect(canvas.queryByRole("button", { name: "Retry" })).toBeVisible()
  },
})

/** Teams scope editor of a Workspace source: the list of teams still loads. */
export const Loading = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(teamsPath("/teams"), async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await expect(await canvas.findByText("Loading teams")).toBeInTheDocument()
  },
})
