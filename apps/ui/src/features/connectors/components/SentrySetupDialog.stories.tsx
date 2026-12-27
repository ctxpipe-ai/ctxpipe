import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import {
  sentryProjectsHandler,
  sentryStatusHandler,
  sentryStoryStatus,
} from "@/mocks/sentry-handlers"
import { workspaceListHandler } from "@/mocks/workspace-handlers"
import {
  connectionUsageHandler,
  workspaceSourceAddHandlers,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { docsWorkspace } from "../../workspaces/workspace-fixtures"
import type { SentrySetupStep } from "../sentry-setup-model"
import { SentrySetupDialog } from "./SentrySetupDialog"

const orgSlug = "acme"
const connectionId = "con_8s2k4m9x1q7d"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string; openAt?: SentrySetupStep }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <SentrySetupDialog
      orgSlug={orgSlug}
      connectionId={id}
      openAt={props.openAt}
      isOpen
      onOpenChange={() => {}}
      onConnectionIdChange={setId}
    />
  )
}

const meta = preview.meta({
  title: "Components/Connections/SentrySetupDialog",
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
  new URL(request.url).pathname.endsWith("/api/v1/connectors/sentry")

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

/** Fill the form of the Connect Sentry step, except the organization slug. */
async function typeCredentials(
  body: ReturnType<typeof within>,
  token = "token-fixture",
) {
  await userEvent.type(body.getByLabelText("Token"), token)
  await userEvent.type(body.getByLabelText("Client secret"), "secret-fixture")
}

/**
 * Sentry setup dialog, which connects a Sentry organization to ctxpipe: the
 * user enters the slug, the token and the client secret, and moves on to the
 * webhook step, which shows the webhook URL.
 */
export const ConnectWithCredentials = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() => HttpResponse.json({ connectionId })),
      sentryStatusHandler(sentryStoryStatus()),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    const slug = await visible(await body.findByLabelText("Organization slug"))
    await userEvent.type(slug, "acme")
    await userEvent.type(body.getByLabelText("Token"), "token-fixture")
    // The webhook check needs the client secret.
    await waitFor(() =>
      expect(
        body.getByRole("button", { name: "Connect Sentry" }),
      ).toBeDisabled(),
    )
    await userEvent.type(body.getByLabelText("Client secret"), "secret-fixture")
    await userEvent.click(body.getByRole("button", { name: "Connect Sentry" }))
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Add the Sentry webhook" }),
      ).toBeVisible(),
    )
    await expect(
      body.getByText(
        "https://app.example.com/api/v1/webhook/sentry/con_8s2k4m9x1q7d",
      ),
    ).toBeVisible()
    await expect(calls).toEqual([
      {
        path: `/${orgSlug}/api/v1/connectors/sentry`,
        body: {
          organizationSlug: "acme",
          apiToken: "token-fixture",
          clientSecret: "secret-fixture",
        },
      },
    ])
  },
})

/**
 * Sentry setup dialog at the Connect Sentry step: the user pressed Connect
 * Sentry, and ctxpipe refused the token because it can write.
 */
export const TokenRefused = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() =>
        HttpResponse.json(
          {
            error:
              "Remove these permissions from the integration: event:write. The connector only reads. Use only org:read, project:read, event:read.",
          },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.type(
      await visible(await body.findByLabelText("Organization slug")),
      "acme",
    )
    await typeCredentials(body)
    await userEvent.click(body.getByRole("button", { name: "Connect Sentry" }))
    await waitFor(() =>
      expect(body.getByText(/Remove these permissions/)).toBeVisible(),
    )
    await expect(
      body.getByRole("heading", { name: "Connect Sentry" }),
    ).toBeVisible()
  },
})

/**
 * Sentry setup dialog that the user opened from the connector card to read the
 * webhook steps again: Continue goes on to the Workspaces step.
 */
export const WebhookStepsAgain = meta.story({
  args: { connectionId, openAt: "webhook" },
  beforeEach: ({ msw }) => {
    msw.use(
      sentryStatusHandler(sentryStoryStatus()),
      workspaceListHandler([docsWorkspace]),
      sentryProjectsHandler,
      connectionUsageHandler([]),
    )
  },
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the state from which AddToWorkspaces starts.",
    },
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByRole("heading", { name: "Add the Sentry webhook" }),
    )
    await userEvent.click(body.getByRole("button", { name: "Continue" }))
    await visible(
      await body.findByRole("heading", { name: "Add Sentry to Workspaces" }),
    )
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * Sentry setup dialog, which connects a Sentry organization to ctxpipe: the user
 * adds a project to a Workspace and reaches the merge step.
 */
export const AddToWorkspaces = meta.story({
  name: "Add Sentry to Workspaces",
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      sentryStatusHandler(sentryStoryStatus()),
      workspaceListHandler([docsWorkspace]),
      sentryProjectsHandler,
      ...workspaceSourceAddHandlers(addCalls),
      connectionUsageHandler([]),
    )
  },
  play: async ({ canvasElement }) => {
    addCalls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByRole("heading", {
        name: "Add Sentry to Workspaces",
      }),
    )
    const add = body.getByRole("button", { name: "Add to Workspaces" })
    await expect(add).toBeDisabled()
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "Web App" }),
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
            provider: "sentry",
            connectionId,
            scope: { projects: ["web-app"] },
          },
        },
      },
    ])
  },
})

/**
 * Sentry setup dialog, which connects a Sentry organization to ctxpipe: the saved
 * token was revoked and the user enters a new token.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      sentryStatusHandler(sentryStoryStatus({ status: "revoked" })),
      recordConnect(() => HttpResponse.json({ connectionId })),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByText(/Sentry does not accept the saved token/),
    )
    // The organization of a connection does not change on a reconnect.
    await expect(body.getByLabelText("Organization slug")).toHaveValue("acme")
    // Without a client secret, ctxpipe keeps the saved one.
    await userEvent.type(body.getByLabelText("Token"), "token-new")
    await userEvent.click(body.getByRole("button", { name: "Connect Sentry" }))
    await waitFor(() =>
      expect(calls).toEqual([
        {
          path: `/${orgSlug}/api/v1/connectors/sentry`,
          body: {
            organizationSlug: "acme",
            apiToken: "token-new",
            connectionId,
          },
        },
      ]),
    )
  },
})
