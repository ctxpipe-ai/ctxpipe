import { WRITE_STATUS_REASONS } from "backend/domain/workspaces/write-status"
import { HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { InlineAlert } from "@/components/ui/InlineAlert"
import { GITHUB_SETUP_RESULT_KEY } from "@/lib/popup"
import {
  githubInstallationLinkedHandler,
  githubInstallationNoneHandler,
  signedInHandlers,
} from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../.storybook/decorators/with-story-route"
import preview from "../../../.storybook/preview"
import { readOnlyWorkspace } from "./workspace-fixtures"
import { WriteAccessFix, WriteAccessReason } from "./WriteAccessFix"

const lostAccessWorkspace = {
  ...readOnlyWorkspace,
  readOnlyReason: WRITE_STATUS_REASONS.notInInstallation,
}

const meta = preview.meta({
  title: "Components/Workspaces/WriteAccessFix",
  component: WriteAccessFix,
  decorators: [
    // The cause and its button show together, as in the settings.
    (Story) => (
      <div className="max-w-2xl bg-zinc-950 p-6">
        <InlineAlert variant="warning" title="Read-only" actions={<Story />}>
          <WriteAccessReason workspace={lostAccessWorkspace} />
        </InlineAlert>
      </div>
    ),
  ],
  parameters: {
    app: "root",
    storyRoute: {
      pattern: "orgIndex",
      orgSlug: "acme",
    } satisfies StoryRouteParams,
    review: { kind: "component" },
  },
  args: {
    orgSlug: "acme",
    workspace: lostAccessWorkspace,
    onCheck: fn(),
  },
})

/**
 * The alert of a read-only Workspace. The organization has no GitHub
 * installation that ctxpipe can open, so the button goes to Connectors, where
 * an owner connects GitHub again.
 */
export const OpenConnectors = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, githubInstallationNoneHandler)
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: "Open Connectors" }),
      ).toBeVisible(),
    )
    await expect(
      canvas.queryByRole("button", { name: "Give access on GitHub" }),
    ).toBeNull()
  },
})

/** The requests of the AppInstalledAgain story, in order. */
const installedAgain: { requests: unknown[] } = { requests: [] }

/**
 * The alert of a read-only Workspace after an owner removed the GitHub App and
 * installed it again. GitHub returns a new installation, so the connection
 * takes it before ctxpipe checks the access.
 */
export const AppInstalledAgain = meta.story({
  tags: ["required"],
  beforeEach: ({ msw }) => {
    installedAgain.requests = []
    msw.use(
      ...signedInHandlers,
      githubInstallationLinkedHandler,
      http.post("*/api/v1/github/installation", async ({ request }) => {
        installedAgain.requests.push(await request.json())
        return HttpResponse.json({
          id: "con_story_github",
          installationId: 5151,
        })
      }),
      http.post("*/api/v1/workspaces/:slug/check-write-access", () => {
        installedAgain.requests.push("check")
        return HttpResponse.json({
          ...readOnlyWorkspace,
          writeStatus: "unknown",
          readOnlyReason: null,
          writeAccessFix: null,
        })
      }),
    )
  },
  parameters: {
    visual: {
      skip: "Behavior test: it looks the same as OpenConnectors, with another button.",
    },
    intent:
      "Catches a Workspace that stays read-only after the GitHub App was removed and installed again, because its connection keeps the old installation. Not for a repository that returns to the same installation.",
  },
  play: async ({ canvasElement, args }) => {
    const give = await within(canvasElement).findByRole("button", {
      name: "Give access on GitHub",
    })
    await waitFor(() => expect(give).not.toHaveAttribute("data-pending"))
    const open = window.open
    window.open = (url) => {
      // The setup page in the popup writes the result, then closes the popup.
      localStorage.setItem(
        GITHUB_SETUP_RESULT_KEY,
        JSON.stringify({
          installationId: 5151,
          popupFlowNonce: new URL(String(url)).searchParams.get("state"),
        }),
      )
      return { closed: true, focus() {} } as Window
    }
    try {
      await userEvent.click(give)
    } finally {
      window.open = open
    }
    await waitFor(() =>
      expect(installedAgain.requests).toEqual([
        {
          installationId: 5151,
          connectionId: "con_story_github",
          workspaceSlug: args.workspace.slug,
        },
        "check",
      ]),
    )
    await expect(args.onCheck).toHaveBeenCalledOnce()
  },
})
