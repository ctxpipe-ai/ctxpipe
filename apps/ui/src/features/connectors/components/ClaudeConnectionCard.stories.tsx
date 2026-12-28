import { HttpResponse, http } from "msw"
import type { ComponentProps } from "react"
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
import { ClaudeConnectionCard } from "./ClaudeConnectionCard"

const orgSlug = "acme"
const connectionId = "con_story_claude"
const connection = { id: connectionId, status: "connected" as const }
const onOpenSetup = fn()

const meta = preview.meta({
  title: "Components/Connections/ClaudeCard",
  component: ClaudeConnectionCard,
  args: { orgSlug, connection, onOpenSetup },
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

const card = (props: ComponentProps<typeof ClaudeConnectionCard>) => (
  <div className="max-w-xl p-6">
    <ClaudeConnectionCard {...props} />
  </div>
)

/**
 * Claude artifacts card on the Connectors page: the key works, and the open
 * card has the Manage action and Replace the key.
 */
export const Connected = meta.story({
  render: card,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    onOpenSetup.mockClear()
    await userEvent.click(
      canvas.getByRole("button", { name: "Claude artifacts" }),
    )
    await userEvent.click(
      await canvas.findByRole("button", { name: "Replace the key" }),
    )
    await expect(onOpenSetup).toHaveBeenLastCalledWith({ reconnect: true })
    // Manage opens the setup at the Workspaces step.
    await userEvent.click(canvas.getByRole("button", { name: "Manage" }))
    await expect(onOpenSetup).toHaveBeenLastCalledWith()
  },
})

/**
 * Claude artifacts card on the Connectors page, opened by the admin: Claude no
 * longer accepts the saved key, so the status is Needs reconnect and the
 * details end with Reconnect Claude.
 */
export const RevokedOpensReconnect = meta.story({
  name: "Revoked, reconnect opens setup",
  render: card,
  args: { connection: { ...connection, status: "needs_reconnect" } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Needs reconnect")).toBeInTheDocument(),
    )
    onOpenSetup.mockClear()
    await userEvent.click(
      canvas.getByRole("button", { name: "Claude artifacts" }),
    )
    await waitFor(() =>
      expect(
        canvas.getByText(/Claude does not accept the saved key/),
      ).toBeVisible(),
    )
    const [reconnect] = await canvas.findAllByRole("button", {
      name: /^Reconnect Claude/,
    })
    if (!reconnect) throw new Error("No Reconnect Claude action")
    await userEvent.click(reconnect)
    await expect(onOpenSetup).toHaveBeenCalledTimes(1)
  },
})

const deleted = fn()

/**
 * Claude artifacts card on the Connectors page: the user removes the connector
 * through the actions menu and a confirm dialog.
 */
export const Remove = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: after the remove, the product no longer shows this card.",
    },
  },
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      http.delete(
        ({ request }) =>
          new URL(request.url).pathname.endsWith("/api/v1/connectors/claude"),
        ({ request }) => {
          deleted(new URL(request.url).searchParams.get("connectionId"))
          return new HttpResponse(null, { status: 204 })
        },
      ),
    )
  },
  play: async ({ canvasElement }) => {
    deleted.mockClear()
    const canvas = within(canvasElement)
    await canvas.findByText("Connected")
    await userEvent.click(
      canvas.getByRole("button", {
        name: "Claude artifacts connector actions",
      }),
    )
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await body.findByRole("menuitem", { name: "Remove connector" }),
    )
    const dialog = await body.findByRole("alertdialog")
    // The dialog fades in.
    await waitFor(() =>
      expect(
        within(dialog).getByText(/Delete the key in Claude too/),
      ).toBeVisible(),
    )
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Remove connector" }),
    )
    await waitFor(() => expect(deleted).toHaveBeenCalledWith(connectionId))
  },
})
