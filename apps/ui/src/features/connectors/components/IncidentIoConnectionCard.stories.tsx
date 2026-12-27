import { delay, HttpResponse, http } from "msw"
import type { ReactNode } from "react"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import {
  incidentIoStatusHandler,
  incidentIoStoryStatus,
} from "@/mocks/incident-io-handlers"
import {
  connectionUsageHandler,
  connectionUsageItem,
  activeMemberRoleHandler,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { IncidentIoConnectionCard } from "./IncidentIoConnectionCard"

const orgSlug = "acme"
const connectionId = "con_story_incident_io"
const onOpenSetup = fn()

const meta = preview.meta({
  title: "Components/Connections/IncidentIoCard",
  component: IncidentIoConnectionCard,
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
    <IncidentIoConnectionCard
      orgSlug={orgSlug}
      connectionId={connectionId}
      onOpenSetup={onOpenSetup}
    />,
  )

/**
 * incident.io connection card on the Connectors page: connected with the webhook
 * set up, card open with the Manage action.
 */
export const Connected = meta.story({
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      incidentIoStatusHandler(
        incidentIoStoryStatus({ webhookConfigured: true }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    // The organization slug is the account name.
    await expect(canvas.getByText("acme")).toBeInTheDocument()
    await expect(
      canvas.queryByRole("button", { name: /Add the webhook/ }),
    ).toBeNull()
    // As on the other connector cards, Manage opens the setup at the
    // Workspaces step.
    onOpenSetup.mockClear()
    await userEvent.click(canvas.getByRole("button", { name: "incident.io" }))
    await userEvent.click(await canvas.findByRole("button", { name: "Manage" }))
    await expect(onOpenSetup).toHaveBeenCalledWith()
  },
})

/**
 * incident.io connection card on the Connectors page: connected but with no
 * webhook, so incidents sync once a day and an Add the webhook action shows.
 */
export const WebhookMissing = meta.story({
  name: "No webhook, setup opens at the webhook step",
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(incidentIoStatusHandler(incidentIoStoryStatus()))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    onOpenSetup.mockClear()
    await userEvent.click(canvas.getByRole("button", { name: "incident.io" }))
    await waitFor(() =>
      expect(
        canvas.getByText(/Incidents sync once a day until you add the webhook/),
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
 * incident.io connection card on the Connectors page: the webhook is saved and
 * the card offers to replace its signing secret.
 */
export const ReplaceSigningSecret = meta.story({
  name: "Webhook saved, its secret can be replaced",
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      incidentIoStatusHandler(
        incidentIoStoryStatus({ webhookConfigured: true }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    onOpenSetup.mockClear()
    await userEvent.click(canvas.getByRole("button", { name: "incident.io" }))
    await userEvent.click(
      await canvas.findByRole("button", { name: "Replace the signing secret" }),
    )
    await expect(onOpenSetup).toHaveBeenCalledWith({ replaceWebhook: true })
  },
})

/**
 * incident.io card on the Connectors page, opened by the admin: incident.io no
 * longer accepts the saved key, so the status is Needs reconnect and the
 * details end with Reconnect incident.io.
 */
export const RevokedOpensReconnect = meta.story({
  name: "Revoked, reconnect opens setup",
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      incidentIoStatusHandler(
        incidentIoStoryStatus({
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
    await userEvent.click(canvas.getByRole("button", { name: "incident.io" }))
    await waitFor(() =>
      expect(
        canvas.getByText(/incident.io does not accept the saved key/),
      ).toBeVisible(),
    )
    const [reconnect] = await canvas.findAllByRole("button", {
      name: /^Reconnect incident.io/,
    })
    if (!reconnect) throw new Error("No Reconnect incident.io action")
    await userEvent.click(reconnect)
    await expect(onOpenSetup).toHaveBeenCalledTimes(1)
  },
})

/**
 * incident.io card on the Connectors page, opened by the admin: the plan of the
 * incident.io organization has no credits left for post-mortem content, so a
 * warning says that incidents still sync and that the last copy stays.
 */
export const PostmortemsStopped = meta.story({
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      incidentIoStatusHandler(
        incidentIoStoryStatus({
          webhookConfigured: true,
          problem:
            "incident.io has no credits left to give post-mortem content. Incidents and follow-ups still sync, and the last copy of each post-mortem stays.",
        }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Connected")).toBeInTheDocument(),
    )
    await userEvent.click(canvas.getByRole("button", { name: "incident.io" }))
    await waitFor(() =>
      expect(canvas.getByText(/no credits left/)).toBeVisible(),
    )
  },
})

const deleted = fn()

/**
 * incident.io connection card on the Connectors page: the user removes the
 * connector through the actions menu and a confirm dialog.
 */
export const Remove = meta.story({
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      incidentIoStatusHandler(
        incidentIoStoryStatus({ webhookConfigured: true }),
      ),
      http.delete(
        ({ request }) =>
          new URL(request.url).pathname.endsWith(
            "/api/v1/connectors/incident-io",
          ),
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
      name: "incident.io connector actions",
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
 * incident.io connection card on the Connectors page: the status request has not
 * returned, so the card is still checking.
 */
export const Checking = meta.story({
  render: card,
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname.endsWith(
            "/api/v1/connectors/incident-io/status",
          ),
        async () => {
          await delay("infinite")
          return HttpResponse.json({})
        },
      ),
    )
  },
})
