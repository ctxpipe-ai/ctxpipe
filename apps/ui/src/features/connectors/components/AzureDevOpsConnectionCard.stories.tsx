import { HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { azureDevOpsPath } from "@/mocks/azure-devops-handlers"
import { signedInHandlers } from "@/mocks/handlers"
import {
  activeMemberRoleHandler,
  connectionUsageHandler,
  connectionUsageItem,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { AzureDevOpsConnectionCard } from "./AzureDevOpsConnectionCard"

const orgSlug = "acme"
const connection = {
  id: "con_story_azure",
  type: "azure-devops" as const,
  displayName: "Robin Lee",
  status: "connected" as const,
  createdAt: "2026-08-15T10:00:00.000Z",
  updatedAt: "2026-08-15T10:00:00.000Z",
}

const meta = preview.meta({
  title: "Components/Connections/AzureDevOpsCard",
  component: AzureDevOpsConnectionCard,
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
 * Azure DevOps card on the Connectors page, opened by the admin: the
 * Microsoft account is connected and used in one Workspace, and the details end with
 * Manage.
 */
export const Connected = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByText("Connected")
    await userEvent.click(canvas.getByRole("button", { name: "Azure DevOps" }))
    await expect(canvas.getByText("Robin Lee")).toBeInTheDocument()
    await userEvent.click(await canvas.findByRole("button", { name: "Manage" }))
    await expect(args.onOpenSetup).toHaveBeenCalled()
  },
})

/**
 * Azure DevOps card on the Connectors page after the person took the access of
 * ctxpipe away at Microsoft: the card shows Needs reconnect, and the admin opened
 * it to see the cause.
 */
export const NeedsReconnect = meta.story({
  args: { connection: { ...connection, status: "needs_reconnect" } },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByText("Needs reconnect")
    await userEvent.click(canvas.getByRole("button", { name: "Azure DevOps" }))
    await waitFor(() =>
      expect(
        canvas.getByText(/Reconnect with an account of the same company/),
      ).toBeVisible(),
    )
    const [reconnect] = await canvas.findAllByRole("button", {
      name: /^Reconnect Azure DevOps/,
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
    body.getByRole("button", { name: "Azure DevOps connector actions" }),
  )
  await userEvent.click(
    await body.findByRole("menuitem", { name: "Remove connector" }),
  )
  const dialog = within(await body.findByRole("alertdialog"))
  await waitFor(() =>
    expect(
      dialog.getByText(/remove ctxpipe at myapps.microsoft.com/),
    ).toBeVisible(),
  )
  return dialog
}

/**
 * Azure DevOps card on the Connectors page, where the admin chose Remove
 * connector: the dialog says what stays in GitHub and how to end the access at
 * Microsoft.
 */
export const Remove = meta.story({
  play: async ({ canvasElement }) => {
    await openRemoveDialog(canvasElement)
  },
})

const deleted = fn()

/**
 * Azure DevOps card on the Connectors page after the admin confirmed the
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
      http.delete(azureDevOpsPath(""), ({ request }) => {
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
