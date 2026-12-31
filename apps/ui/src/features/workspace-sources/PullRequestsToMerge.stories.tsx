import { useQuery } from "@tanstack/react-query"
import { HttpResponse, http } from "msw"
import { expect, userEvent, waitFor, within } from "storybook/test"

import { Skeleton } from "@/components/ui/Skeleton"
import { ConnectorSetupStepper } from "@/features/connectors/components/ConnectorSetupStepper"
import { signedInHandlers } from "@/mocks/handlers"
import {
  workspaceSourceFixture,
  workspaceSourceList,
  workspaceSourcesHandler,
} from "@/mocks/workspace-sources-handlers"

import type { StoryRouteParams } from "../../../.storybook/decorators/with-story-route"
import preview from "../../../.storybook/preview"
import { workspaceSourcesOptions } from "./queries"
import type { OpenedPullRequest } from "./useAddToWorkspaces"

/**
 * The merge step as a setup shows it: the last item of the setup steps, a
 * card with its marker. `ConnectorSetupStepper` frames `PullRequestsToMerge`.
 */
function MergeStepInSetup(props: {
  orgSlug: string
  pullRequests: OpenedPullRequest[]
}) {
  return (
    <ConnectorSetupStepper
      steps={[
        { id: "connect", label: "Connect Slack" },
        { id: "workspaces", label: "Add to Workspaces" },
      ]}
      currentIndex={2}
      mergeStep={{ orgSlug: props.orgSlug, pullRequests: props.pullRequests }}
    />
  )
}

const meta = preview.meta({
  title: "Components/WorkspaceSources/PullRequestsToMerge",
  component: MergeStepInSetup,
  decorators: [
    (Story) => (
      <div className="max-w-xl bg-zinc-950 p-6">
        <Story />
      </div>
    ),
  ],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers)
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: {
      pattern: "orgIndex",
      orgSlug: "acme",
    } satisfies StoryRouteParams,
  },
  args: {
    orgSlug: "acme",
    pullRequests: [
      {
        url: "https://github.com/acme/docs/pull/8",
        workspaceSlug: "docs",
        path: "slack",
        scope: null,
      },
      {
        url: "https://github.com/acme/eng/pull/9",
        workspaceSlug: "eng",
        path: "slack",
        scope: { channels: ["C2"] },
      },
    ],
  },
})

/** Whether the story user merged the scope change on GitHub. */
let scopeMerged = false

/**
 * Last step of the Slack connector setup, which lists the pull requests that
 * the setup opened: the user merged both on GitHub, so the step says Pull
 * requests merged and each link says Merged. One pull request removes a source,
 * and the other changes a scope. Two reads fail after the first merge.
 */
export const RemoveAndScopeChange = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get("/acme/api/v1/workspaces/docs/sources", () =>
        HttpResponse.json(workspaceSourceList()),
      ),
      http.get("/acme/api/v1/workspaces/eng/sources", () =>
        HttpResponse.json(
          workspaceSourceList({
            items: [
              workspaceSourceFixture({
                path: "slack",
                provider: "slack",
                scope: { channels: [scopeMerged ? "C2" : "C1"] },
              }),
            ],
          }),
        ),
      ),
    )
    scopeMerged = false
  },
  play: async ({ canvasElement, msw }) => {
    const canvas = within(canvasElement)
    await waitFor(() => {
      expect(
        canvas.getByRole("heading", { name: "Waiting for Workspace sources" }),
      ).toBeVisible()
      expect(canvas.getByText("Checking for changes")).toBeVisible()
    })
    await waitFor(() => expect(canvas.getByText("Merged")).toBeVisible())
    await expect(canvas.getAllByText("Merged")).toHaveLength(1)

    // The server recovers after the first read and its usual retry fail.
    for (let i = 0; i < 2; i++)
      msw.use(
        http.get(
          "/acme/api/v1/workspaces/eng/sources",
          () => HttpResponse.json({}, { status: 503 }),
          { once: true },
        ),
      )
    await waitFor(
      () => expect(canvas.getByText("Could not check sources")).toBeVisible(),
      { timeout: 10_000 },
    )
    await expect(canvas.getByText("Merged")).toBeVisible()
    scopeMerged = true
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }))
    await waitFor(
      () =>
        expect(
          canvas.getByRole("heading", { name: "Pull requests merged" }),
        ).toBeVisible(),
      { timeout: 5_000 },
    )
    await expect(canvas.getAllByText("Merged")).toHaveLength(2)
    await waitFor(() =>
      expect(canvas.queryByText("Checking for changes")).toBeNull(),
    )
  },
})

/**
 * The Workspace source list failed to load after setup opened a pull request.
 * An older list has the same scope. Only a new read can confirm the change.
 */
export const SourceCheckFailed = meta.story({
  decorators: [
    function WithOldList(Story) {
      const previous = useQuery(workspaceSourcesOptions("acme", "docs"))
      return previous.data ? <Story /> : <Skeleton className="h-24 w-full" />
    },
  ],
  args: {
    pullRequests: [
      {
        url: "https://github.com/acme/docs/pull/8",
        workspaceSlug: "docs",
        path: "sources/slack/slack.md",
        scope: { channels: ["C2"] },
      },
    ],
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        "/acme/api/v1/workspaces/docs/sources",
        () =>
          HttpResponse.json(
            workspaceSourceList({
              items: [
                workspaceSourceFixture({
                  path: "sources/slack/slack.md",
                  provider: "slack",
                  scope: { channels: ["C2"] },
                }),
              ],
            }),
          ),
        { once: true },
      ),
      workspaceSourcesHandler("error"),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    // Wait for the query retry after the server error.
    await waitFor(
      () => expect(canvas.getByText("Could not check sources")).toBeVisible(),
      { timeout: 5_000 },
    )
    await waitFor(() =>
      expect(canvas.queryByText("Checking for changes")).toBeNull(),
    )
    await waitFor(() => expect(canvas.queryByText("Merged")).toBeNull())
  },
})

/**
 * Slack setup waits for a scope change in one Workspace. GitHub cannot list
 * the open pull requests for the other Workspace, so the admin must check it.
 */
export const GithubUnavailable = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get("/acme/api/v1/workspaces/docs/sources", () =>
        HttpResponse.json(
          workspaceSourceList({
            items: [
              workspaceSourceFixture({ path: "slack", provider: "slack" }),
            ],
            pendingChanges: [
              {
                path: "slack",
                provider: "slack",
                action: "remove",
                pullRequestUrl: "https://github.com/acme/docs/pull/8",
                createdAt: "2026-10-14T11:53:09Z",
              },
            ],
          }),
        ),
      ),
      http.get("/acme/api/v1/workspaces/eng/sources", () =>
        HttpResponse.json(workspaceSourceList()),
      ),
    )
  },
  play: async ({ canvasElement, msw }) => {
    const canvas = within(canvasElement)
    await waitFor(() => {
      expect(
        canvas.getByRole("heading", { name: "Merge the pull requests" }),
      ).toBeVisible()
      expect(canvas.getByText("Checking for changes")).toBeVisible()
      expect(canvas.getByText("Open")).toBeVisible()
    })
    msw.use(
      http.get("/acme/api/v1/workspaces/docs/sources", () =>
        HttpResponse.json(
          workspaceSourceList({
            items: [
              workspaceSourceFixture({ path: "slack", provider: "slack" }),
            ],
            pendingChangesUnavailable: true,
          }),
        ),
      ),
    )
    await waitFor(
      () => {
        expect(canvas.getByText(/Could not check GitHub/)).toBeVisible()
        expect(
          canvas.getByRole("link", { name: /^acme\/docs#8/ }),
        ).toBeVisible()
        expect(canvas.getByText("Checking for changes")).toBeVisible()
        expect(canvas.getByText(/Merge any open pull requests/)).toBeVisible()
        expect(canvas.queryByText(/close this dialog/)).toBeNull()
      },
      { timeout: 10_000 },
    )
  },
})
