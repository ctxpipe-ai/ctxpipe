import { HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import { teamsPath } from "@/mocks/teams-handlers"
import {
  activeMemberRoleHandler,
  connectionUsageHandler,
  connectionUsageItem,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { TeamsConnectionCard } from "./TeamsConnectionCard"

const orgSlug = "acme"
const connection = {
  id: "con_story_teams",
  type: "teams" as const,
  displayName: "Robin Lee",
  status: "connected" as const,
  createdAt: "2026-08-15T10:00:00.000Z",
  updatedAt: "2026-08-15T10:00:00.000Z",
}

const meta = preview.meta({
  title: "Components/Connections/TeamsCard",
  component: TeamsConnectionCard,
  args: { orgSlug, connection, onOpenSetup: fn() },
  decorators: [
    (Story) => (
      <div className="max-w-xl p-6">
        <Story />
      </div>
    ),
  ],
  beforeEach: ({ msw }) => {
    msw.use(
      ...signedInHandlers,
      activeMemberRoleHandler("admin"),
      pendingWorkspaceUpgradesHandler({}),
      connectionUsageHandler([
        connectionUsageItem({ workspaceSlug: "docs", workspaceName: "Docs" }),
      ]),
    )
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: { pattern: "orgIndex", orgSlug } satisfies StoryRouteParams,
  },
})

/**
 * Microsoft Teams card on the Connectors page, opened by the admin: the
 * Microsoft account is connected and used in one Workspace, and the details end with
 * Manage.
 */
export const Connected = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByText("Connected")
    await userEvent.click(
      canvas.getByRole("button", { name: "Microsoft Teams" }),
    )
    await expect(canvas.getByText("Robin Lee")).toBeInTheDocument()
    await userEvent.click(await canvas.findByRole("button", { name: "Manage" }))
    await expect(args.onOpenSetup).toHaveBeenCalled()
  },
})

/**
 * Microsoft Teams card on the Connectors page after the person took the access of
 * ctxpipe away at Microsoft: the card shows Needs reconnect, and the admin opened
 * it to see the cause.
 */
export const NeedsReconnect = meta.story({
  args: { connection: { ...connection, status: "needs_reconnect" } },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByText("Needs reconnect")
    await userEvent.click(
      canvas.getByRole("button", { name: "Microsoft Teams" }),
    )
    await waitFor(() =>
      expect(
        canvas.getByText(/Reconnect with an account of the same company/),
      ).toBeVisible(),
    )
    const [reconnect] = await canvas.findAllByRole("button", {
      name: /^Reconnect Microsoft Teams/,
    })
    if (!reconnect) throw new Error("No Reconnect action")
    await userEvent.click(reconnect)
    await expect(args.onOpenSetup).toHaveBeenCalled()
  },
})

async function openRemoveDialog(canvasElement: HTMLElement) {
  const body = within(canvasElement.ownerDocument.body)
  await body.findByText("Connected")
  await userEvent.click(
    body.getByRole("button", { name: "Microsoft Teams connector actions" }),
  )
  await userEvent.click(
    await body.findByRole("menuitem", { name: "Remove connector" }),
  )
  const dialog = within(await body.findByRole("alertdialog"))
  await waitFor(() =>
    expect(
      dialog.getByText(/remove the ctxpipe app from each team in Teams/),
    ).toBeVisible(),
  )
  return dialog
}

/**
 * Microsoft Teams card on the Connectors page, where the admin chose Remove
 * connector: the dialog says what stays in GitHub, and that the app must
 * also leave each team in Teams.
 */
export const Remove = meta.story({
  play: async ({ canvasElement }) => {
    await openRemoveDialog(canvasElement)
  },
})

const deleted = fn()

/**
 * Microsoft Teams card on the Connectors page after the admin confirmed the
 * remove dialog: ctxpipe deletes the connection of this card.
 */
export const RemoveConfirmed = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: the page removes the card, which this story renders alone.",
    },
  },
  beforeEach: ({ msw }) => {
    deleted.mockClear()
    msw.use(
      http.delete(teamsPath(""), ({ request }) => {
        deleted(new URL(request.url).searchParams.get("connectionId"))
        return new HttpResponse(null, { status: 204 })
      }),
    )
  },
  play: async ({ canvasElement }) => {
    const dialog = await openRemoveDialog(canvasElement)
    await userEvent.click(
      dialog.getByRole("button", { name: "Remove connector" }),
    )
    await waitFor(() => expect(deleted).toHaveBeenCalledWith(connection.id))
  },
})
