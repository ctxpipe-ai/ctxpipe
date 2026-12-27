import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import {
  incidentIoSeveritiesHandler,
  incidentIoStatusHandler,
  incidentIoStoryStatus,
} from "@/mocks/incident-io-handlers"
import { workspaceListHandler } from "@/mocks/workspace-handlers"
import {
  connectionUsageHandler,
  workspaceSourceAddHandlers,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { docsWorkspace } from "../../workspaces/workspace-fixtures"
import { IncidentIoSetupDialog } from "./IncidentIoSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_incident_io"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string; replaceWebhook?: boolean }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <IncidentIoSetupDialog
      orgSlug={orgSlug}
      connectionId={id}
      replaceWebhook={props.replaceWebhook}
      isOpen
      onOpenChange={() => {}}
      onConnectionIdChange={setId}
    />
  )
}

const meta = preview.meta({
  title: "Components/Connections/IncidentIoSetupDialog",
  component: Dialog,
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, pendingWorkspaceUpgradesHandler({}))
  },
  parameters: {
    app: "root",
    layout: "fullscreen",
    storyRoute: { pattern: "orgIndex", orgSlug } satisfies StoryRouteParams,
    review: { kind: "component" },
  },
  args: {},
})

const connectPath = ({ request }: { request: Request }) =>
  new URL(request.url).pathname.endsWith("/api/v1/connectors/incident-io")

const calls: { path: string; body: unknown }[] = []
const recordConnect = (response: () => Response) =>
  http.post(connectPath, async ({ request }) => {
    calls.push({
      path: new URL(request.url).pathname,
      body: await request.json(),
    })
    return response()
  })

async function visible(element: HTMLElement) {
  // The modal fades in; wait until the step is visible.
  await waitFor(() => expect(element).toBeVisible())
  return element
}

/**
 * incident.io setup dialog, which connects an incident.io organization to
 * ctxpipe: the user pastes an API key and moves on to the webhook step.
 */
export const ConnectWithKey = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() => HttpResponse.json({ connectionId })),
      incidentIoStatusHandler(incidentIoStoryStatus()),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    const key = await visible(await body.findByLabelText("API key"))
    const connect = body.getByRole("button", { name: "Connect incident.io" })
    await expect(connect).toBeDisabled()
    // Only the two read permissions that the sync uses.
    await expect(body.getByText("View data")).toBeVisible()
    await expect(body.getByText("View catalog")).toBeVisible()
    const keyLink = body.getByRole("link", { name: /API keys/ })
    await expect(keyLink).toHaveAttribute(
      "href",
      "https://app.incident.io/~/settings/api-keys",
    )
    await expect(keyLink).toHaveAttribute("target", "_blank")
    await userEvent.type(key, "inc_fixture")
    await userEvent.click(connect)
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Add the incident.io webhook" }),
      ).toBeVisible(),
    )
    await expect(calls).toEqual([
      {
        path: `/${orgSlug}/api/v1/connectors/incident-io`,
        body: { apiKey: "inc_fixture" },
      },
    ])
  },
})

/**
 * incident.io setup dialog at the Connect incident.io step: the admin pressed
 * Connect incident.io, and ctxpipe refused the key because it has no View
 * catalog permission.
 */
export const KeyRefused = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() =>
        HttpResponse.json(
          {
            error:
              "The incident.io API key does not have these permissions: View catalog. Create a key with only View data and View catalog, and paste it here.",
          },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.type(
      await visible(await body.findByLabelText("API key")),
      "inc_bad",
    )
    await userEvent.click(
      body.getByRole("button", { name: "Connect incident.io" }),
    )
    await waitFor(() =>
      expect(
        body.getByText(
          "The incident.io API key does not have these permissions: View catalog. Create a key with only View data and View catalog, and paste it here.",
        ),
      ).toBeVisible(),
    )
    await expect(
      body.getByRole("heading", { name: "Connect incident.io" }),
    ).toBeVisible()
  },
})

const webhookCalls: unknown[] = []
function webhookHandlers() {
  let configured = false
  return [
    http.get(
      ({ request }) =>
        new URL(request.url).pathname.endsWith(
          "/api/v1/connectors/incident-io/status",
        ),
      () =>
        HttpResponse.json(
          incidentIoStoryStatus({ webhookConfigured: configured }),
        ),
    ),
    http.put(
      ({ request }) =>
        new URL(request.url).pathname.endsWith(
          "/api/v1/connectors/incident-io/webhook-secret",
        ),
      async ({ request }) => {
        webhookCalls.push(await request.json())
        configured = true
        return new HttpResponse(null, { status: 204 })
      },
    ),
    workspaceListHandler([docsWorkspace]),
    incidentIoSeveritiesHandler,
    // No Workspace uses the new connection yet.
    connectionUsageHandler([]),
  ]
}

/**
 * incident.io setup dialog, which connects an incident.io organization to ctxpipe: the user
 * saves the signing secret of the webhook and moves on to the Workspaces step.
 */
export const SaveSigningSecret = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(...webhookHandlers())
  },
  play: async ({ canvasElement }) => {
    webhookCalls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByRole("heading", { name: "Add the incident.io webhook" }),
    )
    await expect(
      body.getByText(
        "https://app.example.com/api/v1/webhook/incident-io/con_story_incident_io",
      ),
    ).toBeVisible()
    // As in the other connector setups, a step has no skip: Close leaves.
    await expect(
      body.queryByRole("button", { name: "Skip for now" }),
    ).toBeNull()
    await expect(
      body.getByText("private_incident.incident_updated_v2"),
    ).toBeVisible()
    await expect(body.getByRole("link", { name: /Webhooks/ })).toHaveAttribute(
      "href",
      "https://app.incident.io/~/settings/webhooks",
    )
    await userEvent.type(
      body.getByLabelText("Signing secret"),
      "whsec_c2VjcmV0",
    )
    await userEvent.click(
      body.getByRole("button", { name: "Save signing secret" }),
    )
    await waitFor(() =>
      expect(
        body.getByRole("heading", {
          name: "Add incident.io to Workspaces",
        }),
      ).toBeVisible(),
    )
    await expect(webhookCalls).toEqual([
      { connectionId, webhookSecret: "whsec_c2VjcmV0" },
    ])
  },
})

/**
 * incident.io setup dialog, which connects an incident.io organization to ctxpipe: the
 * webhook step opens with an empty field to replace the saved secret.
 */
export const ReplaceSigningSecret = meta.story({
  args: { connectionId, replaceWebhook: true },
  beforeEach: ({ msw }) => {
    msw.use(
      incidentIoStatusHandler(
        incidentIoStoryStatus({ webhookConfigured: true }),
      ),
    )
  },
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as ConnectWithKey.",
    },
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByRole("heading", { name: "Add the incident.io webhook" }),
    )
    await expect(body.getByLabelText("Signing secret")).toHaveValue("")
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * incident.io setup dialog, which connects an incident.io organization to ctxpipe: the user
 * adds a severity to a Workspace and reaches the merge step.
 */
export const AddToWorkspaces = meta.story({
  name: "Add incident.io to Workspaces",
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      incidentIoStatusHandler(
        incidentIoStoryStatus({ webhookConfigured: true }),
      ),
      workspaceListHandler([docsWorkspace]),
      incidentIoSeveritiesHandler,
      ...workspaceSourceAddHandlers(addCalls),
      connectionUsageHandler([]),
    )
  },
  play: async ({ canvasElement }) => {
    addCalls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByRole("heading", {
        name: "Add incident.io to Workspaces",
      }),
    )
    const add = body.getByRole("button", { name: "Add to Workspaces" })
    await expect(add).toBeDisabled()
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "Critical" }),
    )
    await userEvent.click(add)
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Merge the pull request" }),
      ).toBeVisible(),
    )
    await expect(addCalls).toEqual([
      {
        method: "POST",
        path: `/${orgSlug}/api/v1/workspaces/${docsWorkspace.slug}/sources`,
        body: {
          source: {
            provider: "incident-io",
            connectionId,
            scope: { severities: ["01SEVCRITICAL"] },
          },
        },
      },
    ])
  },
})

/**
 * incident.io setup dialog, which connects an incident.io organization to
 * ctxpipe: the saved key was revoked and the user pastes a new key.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      incidentIoStatusHandler(incidentIoStoryStatus({ status: "revoked" })),
      recordConnect(() => HttpResponse.json({ connectionId })),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByText(/incident\.io does not accept the saved key/),
    )
    await userEvent.type(body.getByLabelText("API key"), "inc_new")
    await userEvent.click(
      body.getByRole("button", { name: "Connect incident.io" }),
    )
    await waitFor(() =>
      expect(calls).toEqual([
        {
          path: `/${orgSlug}/api/v1/connectors/incident-io`,
          body: { apiKey: "inc_new", connectionId },
        },
      ]),
    )
  },
})
