import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, userEvent, waitFor, within } from "storybook/test"

import {
  datadogCatalogHandler,
  datadogStatusHandler,
  datadogStoryStatus,
} from "@/mocks/datadog-handlers"
import { signedInHandlers } from "@/mocks/handlers"
import { workspaceListHandler } from "@/mocks/workspace-handlers"
import {
  connectionUsageHandler,
  workspaceSourceAddHandlers,
  workspaceSourceList,
  workspaceSourcesHandler,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { docsWorkspace } from "../../workspaces/workspace-fixtures"
import { DatadogSetupDialog } from "./DatadogSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_datadog"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string; replaceToken?: boolean }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <DatadogSetupDialog
      orgSlug={orgSlug}
      connectionId={id}
      replaceToken={props.replaceToken}
      isOpen
      onOpenChange={() => {}}
      onConnectionIdChange={setId}
    />
  )
}

const meta = preview.meta({
  title: "Components/Connections/DatadogSetupDialog",
  component: Dialog,
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, pendingWorkspaceUpgradesHandler({}))
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: { pattern: "orgIndex", orgSlug } satisfies StoryRouteParams,
  },
  args: {},
})

const calls: unknown[] = []
const recordConnect = (response: () => Response) =>
  http.post(
    ({ request }) =>
      new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors/datadog`,
    async ({ request }) => {
      calls.push(await request.json())
      return response()
    },
  )

async function visible(element: HTMLElement) {
  // The modal fades in; wait until the step is visible.
  await waitFor(() => expect(element).toBeVisible())
  return element
}

const workspacesHandlers = [
  datadogStatusHandler(datadogStoryStatus()),
  workspaceListHandler([docsWorkspace]),
  connectionUsageHandler([]),
  datadogCatalogHandler(),
]

const SCOPE_ERROR =
  "The access token cannot read all the content. Give the token, and the role of its owner, these permissions: slos_read."

/**
 * Datadog setup dialog, where the admin selects a Datadog site and pastes an
 * access token: Datadog accepts the token and the dialog moves to the
 * Workspaces step.
 */
export const ConnectWithToken = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() => HttpResponse.json({ connectionId })),
      ...workspacesHandlers,
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    const token = await visible(await body.findByLabelText("Access token"))
    const connect = body.getByRole("button", { name: "Connect Datadog" })
    await expect(connect).toBeDisabled()
    // The four read scopes that the sync uses.
    for (const scope of [
      "apm_service_catalog_read",
      "monitors_read",
      "slos_read",
      "notebooks_read",
    ])
      await expect(body.getByText(scope)).toBeVisible()
    await expect(
      body.getByText(/cannot see if the token has more scopes/),
    ).toBeVisible()
    await userEvent.click(body.getByRole("button", { name: /Datadog site/ }))
    await userEvent.click(
      await body.findByRole("option", { name: "EU1 (datadoghq.eu)" }),
    )
    // The link opens the settings of the selected site.
    await waitFor(() =>
      expect(
        body.getByRole("link", { name: /Service Accounts/ }),
      ).toHaveAttribute(
        "href",
        "https://app.datadoghq.eu/organization-settings/service-accounts",
      ),
    )
    await userEvent.type(token, "ddsat_fixture")
    await userEvent.click(connect)
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Add Datadog to Workspaces" }),
      ).toBeVisible(),
    )
    await expect(calls).toEqual([
      { site: "datadoghq.eu", accessToken: "ddsat_fixture" },
    ])
  },
})

/**
 * Datadog setup dialog at the Connect Datadog step: the admin pressed Connect
 * Datadog, and the error names the scope that the token does not have.
 */
export const TokenRefused = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() =>
        HttpResponse.json({ error: SCOPE_ERROR }, { status: 400 }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.type(
      await visible(await body.findByLabelText("Access token")),
      "ddsat_no_slos",
    )
    await userEvent.click(body.getByRole("button", { name: "Connect Datadog" }))
    await waitFor(() => expect(body.getByText(SCOPE_ERROR)).toBeVisible())
    await expect(
      body.getByRole("heading", { name: "Connect Datadog" }),
    ).toBeVisible()
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * The Datadog setup dialog waits after the admin merged a team change on GitHub.
 * The dialog checks for the new source while the Workspace still has the old list.
 */
export const AddToWorkspaces = meta.story({
  name: "Add Datadog to Workspaces",
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(...workspacesHandlers, ...workspaceSourceAddHandlers(addCalls))
  },
  play: async ({ canvasElement, msw }) => {
    addCalls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByRole("heading", { name: "Add Datadog to Workspaces" }),
    )
    const add = body.getByRole("button", { name: "Add to Workspaces" })
    await expect(add).toBeDisabled()
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "payments" }),
    )
    await userEvent.click(add)
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Merge the pull request" }),
      ).toBeVisible(),
    )
    // GitHub no longer lists the pull request. The next poll reads the old sources.
    msw.use(workspaceSourcesHandler(workspaceSourceList()))
    await waitFor(
      () => {
        expect(
          body.getByRole("heading", { name: "Waiting for Workspace sources" }),
        ).toBeVisible()
        expect(body.getByText("Checking for changes")).toBeVisible()
        expect(body.getByText(/a few minutes/)).toBeVisible()
        expect(body.getByRole("link", { name: /^acme\/docs#7/ })).toBeVisible()
        expect(body.queryByText("Merged")).toBeNull()
      },
      { timeout: 10_000 },
    )
    await expect(addCalls).toEqual([
      {
        method: "POST",
        path: `/${orgSlug}/api/v1/workspaces/${docsWorkspace.slug}/sources`,
        body: {
          source: {
            provider: "datadog",
            connectionId,
            scope: { teams: ["payments"] },
          },
        },
      },
    ])
  },
})

/**
 * Datadog setup dialog for a revoked connection: Datadog no longer accepts the
 * saved token, and the admin enters a new one. The site cannot change.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      datadogStatusHandler(datadogStoryStatus({ status: "revoked" })),
      recordConnect(() => HttpResponse.json({ connectionId })),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByText(/Datadog does not accept the saved token/),
    )
    const site = body.getByLabelText("Datadog site")
    await expect(site).toHaveValue("EU1 (datadoghq.eu)")
    await expect(site).toHaveAttribute("readonly")
    await userEvent.type(body.getByLabelText("Access token"), "ddsat_new")
    await userEvent.click(body.getByRole("button", { name: "Connect Datadog" }))
    await waitFor(() =>
      expect(calls).toEqual([
        { site: "datadoghq.eu", accessToken: "ddsat_new", connectionId },
      ]),
    )
  },
})

/**
 * Datadog setup dialog opened from Replace the access token on a connected
 * card: it opens at the token, and a saved token moves it to the Workspaces.
 */
export const ReplaceToken = meta.story({
  args: { connectionId, replaceToken: true },
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as ConnectWithToken.",
    },
  },
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() => HttpResponse.json({ connectionId })),
      ...workspacesHandlers,
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    const token = await visible(await body.findByLabelText("Access token"))
    await expect(body.queryByText(/does not accept/)).toBeNull()
    await userEvent.type(token, "ddsat_new")
    await userEvent.click(body.getByRole("button", { name: "Connect Datadog" }))
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Add Datadog to Workspaces" }),
      ).toBeVisible(),
    )
  },
})
