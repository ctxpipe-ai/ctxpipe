import { HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import {
  activeMemberRoleHandler,
  connectionUsageHandler,
  connectionUsageItem,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { JiraConnectionCard } from "./JiraConnectionCard"

const orgSlug = "acme"
const connectionId = "con_story_jira"
const deleted = fn()

const meta = preview.meta({
  title: "Components/Connections/JiraCard",
  component: JiraConnectionCard,
  args: {
    orgSlug,
    connection: {
      id: connectionId,
      status: "connected",
      displayName: "acme.atlassian.net",
    },
    onOpenSetup: fn(),
  },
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
 * Jira card on the Connectors page, opened by the admin: the Jira site is
 * connected and used in one Workspace, and the details end with Manage.
 */
export const Connected = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText("Connected")).toBeInTheDocument()
    await expect(canvas.getByText("acme.atlassian.net")).toBeInTheDocument()
    await userEvent.click(canvas.getByRole("button", { name: "Jira" }))
    await userEvent.click(await canvas.findByRole("button", { name: "Manage" }))
    await expect(args.onOpenSetup).toHaveBeenCalled()
  },
})

/**
 * Jira card on the Connectors page: the admin started the setup but the app is
 * not installed yet, so the card offers to continue.
 */
export const SetupNotFinished = meta.story({
  args: {
    connection: {
      id: connectionId,
      status: "setup_pending",
      displayName: null,
    },
  },
  beforeEach: ({ msw }) => {
    msw.use(connectionUsageHandler([]))
  },
  play: async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByText("Setup not finished"),
    ).toBeInTheDocument()
  },
})

/**
 * Jira card on the Connectors page, opened by the admin: the app is no longer
 * on the site, so the card shows Needs reconnect and tells what to do.
 */
export const NeedsReconnect = meta.story({
  args: {
    connection: {
      id: connectionId,
      status: "needs_reconnect",
      displayName: "acme.atlassian.net",
    },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText("Needs reconnect")).toBeInTheDocument()
    await userEvent.click(canvas.getByRole("button", { name: "Jira" }))
    await waitFor(() =>
      expect(canvas.getByText(/Install the app again/)).toBeVisible(),
    )
    const [reconnect] = await canvas.findAllByRole("button", {
      name: /^Reconnect Jira/,
    })
    if (!reconnect) throw new Error("No Reconnect Jira action")
    await userEvent.click(reconnect)
    await expect(args.onOpenSetup).toHaveBeenCalled()
  },
})

async function openRemove(canvasElement: HTMLElement) {
  const canvas = within(canvasElement)
  await canvas.findByText("Connected")
  await userEvent.click(
    canvas.getByRole("button", { name: "Jira connector actions" }),
  )
  const body = within(canvasElement.ownerDocument.body)
  await userEvent.click(
    await body.findByRole("menuitem", { name: "Remove connector" }),
  )
  const dialog = within(await body.findByRole("alertdialog"))
  await waitFor(() =>
    expect(
      dialog.getByText(/uninstall it in the Jira admin settings/),
    ).toBeVisible(),
  )
  return dialog
}

/**
 * Jira card on the Connectors page: the admin removes the connector, and the
 * dialog tells that the app stays in Jira until an admin uninstalls it there.
 */
export const ConfirmRemove = meta.story({
  play: async ({ canvasElement }) => {
    await openRemove(canvasElement)
  },
})

/**
 * Jira card on the Connectors page after the admin confirmed the removal:
 * ctxpipe deletes this connection and no other one.
 */
export const Remove = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as Connected.",
    },
  },
  beforeEach: ({ msw }) => {
    deleted.mockClear()
    msw.use(
      http.delete(
        ({ request }) =>
          new URL(request.url).pathname.endsWith("/api/v1/connectors/jira"),
        ({ request }) => {
          deleted(new URL(request.url).searchParams.get("connectionId"))
          return new HttpResponse(null, { status: 204 })
        },
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const dialog = await openRemove(canvasElement)
    await userEvent.click(
      dialog.getByRole("button", { name: "Remove connector" }),
    )
    await waitFor(() => expect(deleted).toHaveBeenCalledWith(connectionId))
  },
})
