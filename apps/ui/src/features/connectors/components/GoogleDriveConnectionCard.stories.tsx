import { HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import {
  googleDrivePath,
  googleDriveStatusHandler,
} from "@/mocks/google-drive-handlers"
import { signedInHandlers } from "@/mocks/handlers"
import {
  activeMemberRoleHandler,
  connectionUsageHandler,
  connectionUsageItem,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { GoogleDriveConnectionCard } from "./GoogleDriveConnectionCard"

const orgSlug = "acme"
const connectionId = "con_story_drive"

const meta = preview.meta({
  title: "Components/Connections/GoogleDriveCard",
  component: GoogleDriveConnectionCard,
  args: { orgSlug, connectionId, onOpenSetup: fn() },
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
 * Google Drive card on the Connectors page, opened by the admin: the Google
 * account is connected and used in one Workspace, and the details end with
 * Manage.
 */
export const Connected = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(googleDriveStatusHandler())
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByText("Connected")
    await userEvent.click(canvas.getByRole("button", { name: "Google Drive" }))
    await expect(canvas.getByText("Robin Lee")).toBeInTheDocument()
    await userEvent.click(await canvas.findByRole("button", { name: "Manage" }))
    await expect(args.onOpenSetup).toHaveBeenCalled()
  },
})

/**
 * Google Drive card on the Connectors page after the person took the access of
 * ctxpipe away at Google: the card shows Needs reconnect, and the admin opened
 * it to see the cause.
 */
export const NeedsReconnect = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(googleDriveStatusHandler("revoked"))
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByText("Needs reconnect")
    await userEvent.click(canvas.getByRole("button", { name: "Google Drive" }))
    await waitFor(() =>
      expect(
        canvas.getByText(/Reconnect the same Google account/),
      ).toBeVisible(),
    )
    const [reconnect] = await canvas.findAllByRole("button", {
      name: /^Reconnect Google Drive/,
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
    body.getByRole("button", { name: "Google Drive connector actions" }),
  )
  await userEvent.click(
    await body.findByRole("menuitem", { name: "Remove connector" }),
  )
  const dialog = within(await body.findByRole("alertdialog"))
  await waitFor(() =>
    expect(
      dialog.getByText(/remove ctxpipe in the settings of the Google/),
    ).toBeVisible(),
  )
  return dialog
}

/**
 * Google Drive card on the Connectors page, where the admin chose Remove
 * connector: the dialog says what stays in GitHub and how to end the access at
 * Google.
 */
export const Remove = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(googleDriveStatusHandler())
  },
  play: async ({ canvasElement }) => {
    await openRemoveDialog(canvasElement)
  },
})

const deleted = fn()

/**
 * Google Drive card on the Connectors page after the admin confirmed the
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
      googleDriveStatusHandler(),
      http.delete(googleDrivePath(""), ({ request }) => {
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
    await waitFor(() => expect(deleted).toHaveBeenCalledWith(connectionId))
  },
})
