import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, userEvent, waitFor, within } from "storybook/test"

import {
  CLAUDE_STORY_ORGANIZATION,
  claudeCatalogHandler,
  claudeStatusHandler,
} from "@/mocks/claude-handlers"
import { signedInHandlers } from "@/mocks/handlers"
import { workspaceListHandler } from "@/mocks/workspace-handlers"
import {
  connectionUsageHandler,
  workspaceSourceAddHandlers,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { docsWorkspace } from "../../workspaces/workspace-fixtures"
import { ClaudeSetupDialog } from "./ClaudeSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_claude"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string; reconnect?: boolean }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <ClaudeSetupDialog
      orgSlug={orgSlug}
      connectionId={id}
      reconnect={props.reconnect}
      isOpen
      onOpenChange={() => {}}
      onConnectionIdChange={setId}
    />
  )
}

const meta = preview.meta({
  title: "Components/Connections/ClaudeSetupDialog",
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
      new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors/claude`,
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
  claudeStatusHandler("installed"),
  workspaceListHandler([docsWorkspace]),
  connectionUsageHandler([]),
  claudeCatalogHandler(),
]

const SCOPE_ERROR =
  "The key does not have the scope read:compliance_user_data. The scopes of a key cannot change, so create a new key."

/**
 * Claude artifacts setup dialog, first step for a new connection: it tells
 * what the key can read and what ctxpipe reads, before the admin pastes it.
 */
export const ConnectStep = meta.story({
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await visible(await body.findByLabelText("Compliance Access Key"))
    await expect(
      body.getByText(/can read every chat, file, project, and session/),
    ).toBeVisible()
    await expect(body.getByText("delete:compliance_user_data")).toBeVisible()
    await expect(
      body.getByRole("button", { name: "Connect Claude" }),
    ).toBeDisabled()
  },
})

/**
 * Claude artifacts setup dialog, where the admin pastes a key: Claude accepts
 * it and the dialog moves to the Workspaces step.
 */
export const ConnectWithKey = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the first state of AddToWorkspaces.",
    },
  },
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() => HttpResponse.json({ connectionId })),
      ...workspacesHandlers,
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.type(
      await visible(await body.findByLabelText("Compliance Access Key")),
      "sk-ant-api01-fixture",
    )
    await userEvent.click(body.getByRole("button", { name: "Connect Claude" }))
    await waitFor(() =>
      expect(
        body.getByRole("heading", {
          name: "Add Claude artifacts to Workspaces",
        }),
      ).toBeVisible(),
    )
    await expect(calls).toEqual([{ apiKey: "sk-ant-api01-fixture" }])
  },
})

/**
 * Claude artifacts setup dialog after the admin pressed Connect Claude: the
 * error under the key names the scope that the key does not have.
 */
export const KeyRefused = meta.story({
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
      await visible(await body.findByLabelText("Compliance Access Key")),
      "sk-ant-api01-no-scope",
    )
    const connect = body.getByRole("button", { name: "Connect Claude" })
    await userEvent.click(connect)
    const error = await body.findByText(SCOPE_ERROR)
    error.scrollIntoView({ block: "center" })
    await visible(error)
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * Claude artifacts setup dialog, second step: the admin selected a Workspace
 * and one shared artifact for it, and can open the pull request.
 */
export const AddToWorkspaces = meta.story({
  name: "Add Claude artifacts to Workspaces",
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(...workspacesHandlers, ...workspaceSourceAddHandlers(addCalls))
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByRole("heading", {
        name: "Add Claude artifacts to Workspaces",
      }),
    )
    const add = body.getByRole("button", { name: "Add to Workspaces" })
    await expect(add).toBeDisabled()
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "Ledger failover runbook" }),
    )
    await waitFor(() => expect(add).toBeEnabled())
  },
})

/**
 * Claude artifacts setup dialog, second step: the admin adds all artifacts of
 * the organization, and the dialog moves to the merge of the pull request.
 */
export const AddAllArtifacts = meta.story({
  args: { connectionId },
  parameters: {
    visual: {
      skip: "Behavior test: the merge step is the same for each connector.",
    },
  },
  beforeEach: ({ msw }) => {
    msw.use(...workspacesHandlers, ...workspaceSourceAddHandlers(addCalls))
  },
  play: async ({ canvasElement }) => {
    addCalls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("radio", { name: /All artifacts shared/ }),
    )
    await userEvent.click(
      body.getByRole("button", { name: "Add to Workspaces" }),
    )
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
            provider: "claude",
            connectionId,
            scope: { organization: CLAUDE_STORY_ORGANIZATION },
          },
        },
      },
    ])
  },
})

/**
 * Claude artifacts setup dialog for a revoked connection: Claude no longer
 * accepts the saved key, and the admin pastes a new one.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      claudeStatusHandler("revoked"),
      recordConnect(() => HttpResponse.json({ connectionId })),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(await body.findByText(/Claude does not accept the saved key/))
    await userEvent.type(
      body.getByLabelText("Compliance Access Key"),
      "sk-ant-api01-new",
    )
    await userEvent.click(body.getByRole("button", { name: "Connect Claude" }))
    await waitFor(() =>
      expect(calls).toEqual([{ apiKey: "sk-ant-api01-new", connectionId }]),
    )
  },
})
