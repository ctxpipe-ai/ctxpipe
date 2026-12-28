import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, userEvent, waitFor, within } from "storybook/test"

import {
  granolaFoldersHandler,
  granolaStatusHandler,
  granolaStoryStatus,
} from "@/mocks/granola-handlers"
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
import { GranolaSetupDialog } from "./GranolaSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_granola"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string; replaceWebhook?: boolean }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <GranolaSetupDialog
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
  title: "Components/Connections/GranolaSetupDialog",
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
  new URL(request.url).pathname.endsWith("/api/v1/connectors/granola")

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
 * Granola setup dialog, which connects a Granola workspace to
 * ctxpipe: the user pastes an API key and moves on to the webhook step.
 */
export const ConnectWithKey = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() => HttpResponse.json({ connectionId })),
      granolaStatusHandler(granolaStoryStatus()),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    const key = await visible(await body.findByLabelText("API key"))
    await userEvent.type(body.getByLabelText("Workspace name"), "Acme")
    const connect = body.getByRole("button", { name: "Connect Granola" })
    await expect(connect).toBeDisabled()
    // The dialog says what never leaves Granola, before the key is pasted.
    await expect(
      body.getByText(/never copies a transcript or a private note/),
    ).toBeVisible()
    const keyLink = body.getByRole("link", { name: /Workspace API keys/ })
    await expect(keyLink).toHaveAttribute(
      "href",
      "https://grano.la/app?path=%2Fsettings%2Fintegrations%2Fworkspace-api-keys",
    )
    await expect(keyLink).toHaveAttribute("target", "_blank")
    await userEvent.type(key, "grn_fixture")
    await userEvent.click(connect)
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Add the Granola webhook" }),
      ).toBeVisible(),
    )
    await expect(calls).toEqual([
      {
        path: `/${orgSlug}/api/v1/connectors/granola`,
        body: { apiKey: "grn_fixture", workspaceName: "Acme" },
      },
    ])
  },
})

/**
 * Granola setup dialog at the Connect Granola step: the admin pressed
 * Connect Granola, and Granola refused the key.
 */
export const KeyRefused = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() =>
        HttpResponse.json(
          {
            error:
              "Granola does not accept this API key. Check that it is active and that you copied all of it, then paste it again.",
          },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.type(
      await visible(await body.findByLabelText("Workspace name")),
      "Acme",
    )
    await userEvent.type(body.getByLabelText("API key"), "grn_bad")
    await userEvent.click(body.getByRole("button", { name: "Connect Granola" }))
    await waitFor(() =>
      expect(
        body.getByText(/Granola does not accept this API key/),
      ).toBeVisible(),
    )
    await expect(
      body.getByRole("heading", { name: "Connect Granola" }),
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
          "/api/v1/connectors/granola/status",
        ),
      () =>
        HttpResponse.json(
          granolaStoryStatus({ webhookConfigured: configured }),
        ),
    ),
    http.put(
      ({ request }) =>
        new URL(request.url).pathname.endsWith(
          "/api/v1/connectors/granola/webhook-secret",
        ),
      async ({ request }) => {
        webhookCalls.push(await request.json())
        configured = true
        return new HttpResponse(null, { status: 204 })
      },
    ),
    workspaceListHandler([docsWorkspace]),
    granolaFoldersHandler,
    // No Workspace uses the new connection yet.
    connectionUsageHandler([]),
  ]
}

/**
 * Granola setup dialog, which connects a Granola workspace to ctxpipe: the user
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
      await body.findByRole("heading", { name: "Add the Granola webhook" }),
    )
    await expect(
      body.getByText(
        "https://app.example.com/api/v1/webhook/granola/con_story_granola",
      ),
    ).toBeVisible()
    // As in the other connector setups, a step has no skip: Close leaves.
    await expect(
      body.queryByRole("button", { name: "Skip for now" }),
    ).toBeNull()
    await expect(body.getByText("note.access_granted")).toBeVisible()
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
          name: "Add Granola to Workspaces",
        }),
      ).toBeVisible(),
    )
    await expect(webhookCalls).toEqual([
      { connectionId, webhookSecret: "whsec_c2VjcmV0" },
    ])
  },
})

/**
 * Granola setup dialog, which connects a Granola workspace to ctxpipe: the
 * webhook step opens with an empty field to replace the saved secret.
 */
export const ReplaceSigningSecret = meta.story({
  args: { connectionId, replaceWebhook: true },
  beforeEach: ({ msw }) => {
    msw.use(
      granolaStatusHandler(granolaStoryStatus({ webhookConfigured: true })),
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
      await body.findByRole("heading", { name: "Add the Granola webhook" }),
    )
    await expect(body.getByLabelText("Signing secret")).toHaveValue("")
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * Granola setup dialog, which connects a Granola workspace to ctxpipe: the user
 * adds a folder to a Workspace and reaches the merge step.
 */
export const AddToWorkspaces = meta.story({
  name: "Add Granola to Workspaces",
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      granolaStatusHandler(granolaStoryStatus({ webhookConfigured: true })),
      workspaceListHandler([docsWorkspace]),
      granolaFoldersHandler,
      ...workspaceSourceAddHandlers(addCalls),
      connectionUsageHandler([]),
    )
  },
  play: async ({ canvasElement }) => {
    addCalls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByRole("heading", {
        name: "Add Granola to Workspaces",
      }),
    )
    const add = body.getByRole("button", { name: "Add to Workspaces" })
    await expect(add).toBeDisabled()
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "Product decisions" }),
    )
    // The dialog says who can read the selected folders.
    await expect(
      body.getByText(/Everyone who can read this Workspace/),
    ).toBeVisible()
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
            provider: "granola",
            connectionId,
            scope: { folders: ["fol_Product0000000"] },
          },
        },
      },
    ])
  },
})

/**
 * Granola setup dialog, which connects a Granola workspace to
 * ctxpipe: the saved key was revoked and the user pastes a new key.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      granolaStatusHandler(granolaStoryStatus({ status: "revoked" })),
      recordConnect(() => HttpResponse.json({ connectionId })),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByText(/Granola does not accept the saved key/),
    )
    await userEvent.type(body.getByLabelText("API key"), "grn_new")
    await userEvent.click(body.getByRole("button", { name: "Connect Granola" }))
    await waitFor(() =>
      expect(calls).toEqual([
        {
          path: `/${orgSlug}/api/v1/connectors/granola`,
          body: { apiKey: "grn_new", connectionId },
        },
      ]),
    )
  },
})
