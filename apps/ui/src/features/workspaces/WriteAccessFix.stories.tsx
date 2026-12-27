import { expect, fn, waitFor, within } from "storybook/test"

import { InlineAlert } from "@/components/ui/InlineAlert"
import {
  githubInstallationNoneHandler,
  signedInHandlers,
} from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../.storybook/decorators/with-story-route"
import preview from "../../../.storybook/preview"
import { readOnlyWorkspace } from "./workspace-fixtures"
import { WriteAccessFix, WriteAccessReason } from "./WriteAccessFix"

const meta = preview.meta({
  title: "Components/Workspaces/WriteAccessFix",
  component: WriteAccessFix,
  decorators: [
    // The cause and its button show together, as in the settings.
    (Story) => (
      <div className="max-w-2xl bg-zinc-950 p-6">
        <InlineAlert variant="warning" title="Read-only" actions={<Story />}>
          <WriteAccessReason workspace={readOnlyWorkspace} />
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
    workspace: readOnlyWorkspace,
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
