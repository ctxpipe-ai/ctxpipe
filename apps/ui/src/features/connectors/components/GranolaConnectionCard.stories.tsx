import { delay, HttpResponse, http } from "msw"
import type { ReactNode } from "react"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import {
  granolaStatusHandler,
  granolaStoryStatus,
} from "@/mocks/granola-handlers"
import { signedInHandlers } from "@/mocks/handlers"
import {
  connectionUsageHandler,
  connectionUsageItem,
  activeMemberRoleHandler,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { GranolaConnectionCard } from "./GranolaConnectionCard"

const orgSlug = "acme"
const connectionId = "con_story_granola"
const onOpenSetup = fn()

const meta = preview.meta({
  title: "Components/Connections/GranolaCard",
  component: GranolaConnectionCard,
  args: { orgSlug, connectionId, onOpenSetup },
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

const shell = (story: ReactNode) => <div className="max-w-xl p-6">{story}</div>
const card = () =>
  shell(
    <GranolaConnectionCard
      orgSlug={orgSlug}
      connectionId={connectionId}
      onOpenSetup={onOpenSetup}
    />,
  )

/**
 * Granola connection card on the Connectors page: connected with the webhook
 * set up, card open with the Manage action.
 */
export const Connected = meta.story({
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      granolaStatusHandler(granolaStoryStatus({ webhookConfigured: true })),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    // The name that the admin typed.
    await expect(canvas.getByText("Acme")).toBeInTheDocument()
    await expect(
      canvas.queryByRole("button", { name: /Add the webhook/ }),
    ).toBeNull()
    // As on the other connector cards, Manage opens the setup at the
    // Workspaces step.
    onOpenSetup.mockClear()
    await userEvent.click(canvas.getByRole("button", { name: "Granola" }))
    await userEvent.click(await canvas.findByRole("button", { name: "Manage" }))
    await expect(onOpenSetup).toHaveBeenCalledWith()
  },
})

/**
 * Granola connection card on the Connectors page: connected but with no
 * webhook, so notes sync once a day and an Add the webhook action shows.
 */
export const WebhookMissing = meta.story({
  name: "No webhook, setup opens at the webhook step",
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(granolaStatusHandler(granolaStoryStatus()))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    onOpenSetup.mockClear()
    await userEvent.click(canvas.getByRole("button", { name: "Granola" }))
    await waitFor(() =>
      expect(
        canvas.getByText(/Notes sync once a day until you add the webhook/),
      ).toBeVisible(),
    )
    const [add] = await canvas.findAllByRole("button", {
      name: /^Add the webhook/,
    })
    if (!add) throw new Error("No Add the webhook action")
    await userEvent.click(add)
    await expect(onOpenSetup).toHaveBeenCalledTimes(1)
  },
})

/**
 * Granola connection card on the Connectors page: the webhook is saved and
 * the card offers to replace its signing secret.
 */
export const ReplaceSigningSecret = meta.story({
  name: "Webhook saved, its secret can be replaced",
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      granolaStatusHandler(granolaStoryStatus({ webhookConfigured: true })),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    onOpenSetup.mockClear()
    await userEvent.click(canvas.getByRole("button", { name: "Granola" }))
    await userEvent.click(
      await canvas.findByRole("button", { name: "Replace the signing secret" }),
    )
    await expect(onOpenSetup).toHaveBeenCalledWith({ replaceWebhook: true })
  },
})

/**
 * Granola card on the Connectors page, opened by the admin: Granola no
 * longer accepts the saved key, so the status is Needs reconnect and the
 * details end with Reconnect Granola.
 */
export const RevokedOpensReconnect = meta.story({
  name: "Revoked, reconnect opens setup",
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      granolaStatusHandler(
        granolaStoryStatus({
          status: "revoked",
          webhookConfigured: true,
        }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Needs reconnect")).toBeInTheDocument(),
    )
    onOpenSetup.mockClear()
    await userEvent.click(canvas.getByRole("button", { name: "Granola" }))
    await waitFor(() =>
      expect(
        canvas.getByText(/Granola does not accept the saved key/),
      ).toBeVisible(),
    )
    const [reconnect] = await canvas.findAllByRole("button", {
      name: /^Reconnect Granola/,
    })
    if (!reconnect) throw new Error("No Reconnect Granola action")
    await userEvent.click(reconnect)
    await expect(onOpenSetup).toHaveBeenCalledTimes(1)
  },
})

/**
 * Granola card on the Connectors page, opened by the admin: the first sync of
 * a large folder did not copy all notes, so a warning says that the next sync
 * copies the rest.
 */
export const NotesWaiting = meta.story({
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      granolaStatusHandler(
        granolaStoryStatus({
          webhookConfigured: true,
          problem:
            "The last sync did not copy all notes. The next sync copies the rest. To start it, select Sync now.",
        }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    await userEvent.click(canvas.getByRole("button", { name: "Granola" }))
    await waitFor(() =>
      expect(canvas.getByText(/did not copy all notes/)).toBeVisible(),
    )
  },
})

const deleted = fn()

/**
 * Granola connection card on the Connectors page: the user removes the
 * connector through the actions menu and a confirm dialog.
 */
export const Remove = meta.story({
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      granolaStatusHandler(granolaStoryStatus({ webhookConfigured: true })),
      http.delete(
        ({ request }) =>
          new URL(request.url).pathname.endsWith("/api/v1/connectors/granola"),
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
      name: "Granola connector actions",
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

/**
 * Granola connection card on the Connectors page: the status request has not
 * returned, so the card is still checking.
 */
export const Checking = meta.story({
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname.endsWith(
            "/api/v1/connectors/granola/status",
          ),
        async () => {
          await delay("infinite")
          return HttpResponse.json({})
        },
      ),
    )
  },
})
