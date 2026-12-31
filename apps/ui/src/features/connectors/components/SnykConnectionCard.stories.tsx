import { HttpResponse, http } from "msw"
import type { ComponentProps } from "react"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import {
  connectionUsageHandler,
  connectionUsageItem,
  activeMemberRoleHandler,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { SnykConnectionCard } from "./SnykConnectionCard"

const orgSlug = "acme"
const connectionId = "con_story_snyk"
const connection = {
  id: connectionId,
  displayName: "Acme",
  status: "connected" as const,
}
const onOpenSetup = fn()

const meta = preview.meta({
  title: "Components/Connections/SnykCard",
  component: SnykConnectionCard,
  args: { orgSlug, connection, onOpenSetup },
  beforeEach: ({ msw }) => {
    msw.use(
      ...signedInHandlers,
      activeMemberRoleHandler("admin"),
      pendingWorkspaceUpgradesHandler({}),
      connectionUsageHandler([
        connectionUsageItem({
          workspaceSlug: "docs",
          workspaceName: "Docs",
        }),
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

const card = (props: ComponentProps<typeof SnykConnectionCard>) => (
  <div className="max-w-xl p-6">
    <SnykConnectionCard {...props} />
  </div>
)

/**
 * Snyk connection card on the Connectors page: connected to the
 * Snyk organization Acme, card open with the Manage action.
 */
export const Connected = meta.story({
  render: card,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    // The Snyk organization is the account name.
    await expect(canvas.getByText("Acme")).toBeInTheDocument()
    // As on the other connector cards, Manage opens the setup at the
    // Workspaces step.
    onOpenSetup.mockClear()
    await userEvent.click(canvas.getByRole("button", { name: "Snyk" }))
    await userEvent.click(await canvas.findByRole("button", { name: "Manage" }))
    await expect(onOpenSetup).toHaveBeenCalledWith()
  },
})

/**
 * Snyk connection card on the Connectors page: the token works, and
 * the open card offers to replace it before it ends.
 */
export const ReplaceToken = meta.story({
  name: "Token can be replaced before it ends",
  parameters: {
    visual: { skip: "Behavior test: it ends in the same state as Connected." },
  },
  render: card,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    onOpenSetup.mockClear()
    await userEvent.click(canvas.getByRole("button", { name: "Snyk" }))
    await userEvent.click(
      await canvas.findByRole("button", { name: "Replace the token" }),
    )
    await expect(onOpenSetup).toHaveBeenCalledWith({ reconnect: true })
  },
})

/**
 * Snyk card on the Connectors page, opened by the admin: Snyk no
 * longer accepts the saved token, so the status is Needs reconnect and the
 * details end with Reconnect Snyk.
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
    await userEvent.click(canvas.getByRole("button", { name: "Snyk" }))
    await waitFor(() =>
      expect(
        canvas.getByText(/Snyk does not accept the saved token/),
      ).toBeVisible(),
    )
    const [reconnect] = await canvas.findAllByRole("button", {
      name: /^Reconnect Snyk/,
    })
    if (!reconnect) throw new Error("No Reconnect Snyk action")
    await userEvent.click(reconnect)
    await expect(onOpenSetup).toHaveBeenCalledTimes(1)
  },
})

const deleted = fn()

/**
 * Snyk connection card on the Connectors page: the user removes the
 * connector through the actions menu and a confirm dialog.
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
          new URL(request.url).pathname.endsWith("/api/v1/connectors/snyk"),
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
    const actions = canvas.getByRole("button", {
      name: "Snyk connector actions",
    })
    await userEvent.click(actions)
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await body.findByRole("menuitem", { name: "Remove connector" }),
    )
    const dialog = await body.findByRole("alertdialog")
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Remove connector" }),
    )
    await waitFor(() => expect(deleted).toHaveBeenCalledWith(connectionId))
    // When the dialog closes, the focus goes back to the actions button.
    await waitFor(() => expect(body.queryByRole("alertdialog")).toBeNull())
    await waitFor(() => expect(actions).toHaveFocus())
  },
})
