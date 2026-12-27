import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, spyOn, userEvent, waitFor, within } from "storybook/test"

import {
  AZURE_DEVOPS_STORY_PROJECTS,
  azureDevOpsOrganizationsHandler,
  azureDevOpsPath,
  azureDevOpsProjectsHandler,
  azureDevOpsSetupHandler,
} from "@/mocks/azure-devops-handlers"
import { signedInHandlers } from "@/mocks/handlers"
import { workspaceListHandler } from "@/mocks/workspace-handlers"
import {
  connectionUsageHandler,
  orgConnectionsHandler,
  workspaceSourceAddHandlers,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { docsWorkspace } from "../../workspaces/workspace-fixtures"
import { AzureDevOpsSetupDialog } from "./AzureDevOpsSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_azure"
const authorizationUrl =
  "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <AzureDevOpsSetupDialog
      orgSlug={orgSlug}
      connectionId={id}
      isOpen
      onOpenChange={() => {}}
      onConnectionIdChange={setId}
    />
  )
}

const startCalls: Array<string | null> = []

const meta = preview.meta({
  title: "Components/Connections/AzureDevOpsSetupDialog",
  component: Dialog,
  beforeEach: ({ msw }) => {
    startCalls.length = 0
    msw.use(
      ...signedInHandlers,
      pendingWorkspaceUpgradesHandler({}),
      azureDevOpsSetupHandler(),
      azureDevOpsOrganizationsHandler(),
      azureDevOpsProjectsHandler(),
      workspaceListHandler([docsWorkspace]),
      connectionUsageHandler([]),
      http.get(azureDevOpsPath("/oauth/start"), ({ request }) => {
        startCalls.push(new URL(request.url).searchParams.get("connectionId"))
        return HttpResponse.json({ authorizationUrl })
      }),
    )
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: { pattern: "orgIndex", orgSlug } satisfies StoryRouteParams,
  },
  args: {},
})

/** The result that the relay page of the popup sends. */
const popupResult = (result: Record<string, string>) =>
  window.postMessage(
    { type: "azure-devops-oauth-complete", orgSlug, ...result },
    window.location.origin,
  )

async function pressConnect(body: ReturnType<typeof within>) {
  await waitFor(() =>
    expect(
      body.getByRole("button", { name: "Connect Microsoft account" }),
    ).toBeVisible(),
  )
  await userEvent.click(
    body.getByRole("button", { name: "Connect Microsoft account" }),
  )
}

/**
 * Azure DevOps setup dialog at its first step: the admin reads who can see the
 * projects before Microsoft opens in a new window. The play connects an
 * account and comes back to this step for a result of another organization.
 */
export const Connect = meta.story({
  play: async ({ canvasElement }) => {
    const open = spyOn(window, "open").mockReturnValue(window)
    const body = within(canvasElement.ownerDocument.body)
    await pressConnect(body)
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        authorizationUrl,
        "ctxpipe-azure-devops-oauth",
        expect.any(String),
      ),
    )
    await expect(startCalls).toEqual([null])
    popupResult({ orgSlug: "another-org", connectionId })
    // An error of this org comes after it, so the first result was read.
    popupResult({ type: "azure-devops-oauth-error", error: "Not connected." })
    await waitFor(() => expect(body.getByText("Not connected.")).toBeVisible())
    await pressConnect(body)
    await waitFor(() => expect(body.queryByText("Not connected.")).toBeNull())
    await expect(
      body.getByText(/Everyone in a Workspace can read the projects/),
    ).toBeVisible()
  },
})

/**
 * Azure DevOps setup dialog after Microsoft ended the sign-in, because the
 * company lets only an admin approve an app: the step stays, tells whom to
 * ask, and offers the same button again.
 */
export const AdminApprovalNeeded = meta.story({
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await body.findByRole("button", { name: "Connect Microsoft account" })
    popupResult({
      type: "azure-devops-oauth-error",
      error:
        "Your company lets only an admin approve ctxpipe. Ask a Microsoft Entra admin to approve it, then connect again.",
    })
    await waitFor(() =>
      expect(
        body.getByText(/Ask a Microsoft Entra admin to approve it/),
      ).toBeVisible(),
    )
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * Azure DevOps setup dialog after the last step: the admin connected an
 * account, chose a Workspace and one project, and now merges the pull request
 * that adds the source.
 */
export const ConnectThenAddToWorkspaces = meta.story({
  beforeEach: ({ msw }) => {
    addCalls.length = 0
    msw.use(
      orgConnectionsHandler([{ id: connectionId, type: "azure-devops" }]),
      ...workspaceSourceAddHandlers(addCalls),
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await body.findByRole("button", { name: "Connect Microsoft account" })
    // Microsoft can cut the link to this page: the popup then only saves it.
    const saved = JSON.stringify({
      type: "azure-devops-oauth-complete",
      orgSlug,
      connectionId,
    })
    window.localStorage.setItem("azure-devops-setup-result", saved)
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "azure-devops-setup-result",
        newValue: saved,
      }),
    )
    await body.findByRole("heading", { name: "Add Azure DevOps to Workspaces" })
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("button", { name: /Organization/ }),
    )
    await userEvent.click(await body.findByRole("option", { name: "acme" }))
    await userEvent.click(
      await body.findByRole("checkbox", { name: "Storefront" }),
    )
    await userEvent.click(
      body.getByRole("button", { name: "Add to Workspaces" }),
    )
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Merge the pull request" }),
      ).toBeVisible(),
    )
    await expect(addCalls[0]?.body).toEqual({
      source: {
        provider: "azure-devops",
        connectionId,
        scope: {
          organization: "acme",
          projects: [
            {
              ...AZURE_DEVOPS_STORY_PROJECTS[0],
              include: ["work-items", "wiki"],
            },
          ],
        },
      },
    })
  },
})

/**
 * Azure DevOps setup dialog for a connection that Microsoft no longer accepts:
 * the admin opened it with Reconnect on the card, and connects an account of
 * the same company again.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      orgConnectionsHandler([
        { id: connectionId, type: "azure-devops", status: "needs_reconnect" },
      ]),
    )
  },
  play: async ({ canvasElement }) => {
    spyOn(window, "open").mockReturnValue(window)
    const body = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        body.getByText(/Connect again with an account of the same company/),
      ).toBeVisible(),
    )
    await pressConnect(body)
    await waitFor(() => expect(startCalls).toEqual([connectionId]))
  },
})
