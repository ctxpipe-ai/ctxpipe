import { expect, fn, userEvent, within } from "storybook/test"

import preview from "../../../.storybook/preview"
import { ConversationPublishBar } from "./ConversationPublishBar"
import type { ConversationCtaChrome } from "./WorkspaceChatChrome"

const syncName = "Sync: commit and push your changes"
const pullUrl = "https://github.com/acme/docs/pull/42"

/** The publish state of a conversation; by default there is nothing to publish. */
function cta(state: {
  sync?: boolean
  pullRequest?: "create" | "show"
  error?: string
}): ConversationCtaChrome {
  const sync = state.sync ?? false
  return {
    commitPush: { visible: sync, enabled: sync, pending: false, onPress: fn() },
    pullRequest: {
      visible: state.pullRequest !== undefined,
      action: state.pullRequest ?? "create",
      pending: false,
      href: state.pullRequest === "show" ? pullUrl : null,
      onPress: fn(),
    },
    error: state.error,
  }
}

const meta = preview.meta({
  title: "Components/Workspaces/ConversationPublishBar",
  component: ConversationPublishBar,
  decorators: [
    (Story) => (
      <div className="w-[44rem] max-w-full bg-card pt-4">
        <Story />
      </div>
    ),
  ],
  parameters: { review: { kind: "component" } },
})

/**
 * Line above the message box of a Workspace chat, as the change bar of other
 * coding agents: the agent changed files, and they are only in this chat. The
 * member presses Sync to push them to GitHub.
 */
export const NotSynced = meta.story({
  args: { cta: cta({ sync: true }) },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByText(
        "These changes are only in this chat. Sync them to GitHub.",
      ),
    ).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: syncName }))
    await expect(args.cta.commitPush.onPress).toHaveBeenCalledOnce()
    await expect(
      canvas.queryByRole("button", { name: "Create PR" }),
    ).not.toBeInTheDocument()
    // The pointer leaves the button, so the screenshot has no tooltip.
    await userEvent.unhover(canvas.getByRole("button", { name: syncName }))
  },
})

/**
 * Line above the message box of a Workspace chat: the changes are on GitHub, on
 * the branch of the chat. The next step is a pull request, so the line has
 * Create PR.
 */
export const ReadyForPullRequest = meta.story({
  args: { cta: cta({ pullRequest: "create" }) },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByText(
        "These changes are on GitHub. Create a pull request to add them to the Workspace.",
      ),
    ).toBeVisible()
    await userEvent.click(canvas.getByRole("button", { name: "Create PR" }))
    await expect(args.cta.pullRequest.onPress).toHaveBeenCalledOnce()
  },
})

/**
 * Line above the message box of a Workspace chat: the pull request is open and
 * has all changes. The Workspace gets them after the merge on GitHub, so the
 * line has a link to the pull request.
 */
export const PullRequestOpen = meta.story({
  args: { cta: cta({ pullRequest: "show" }) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByText(
        "These changes are in the pull request. Merge it to add them to the Workspace.",
      ),
    ).toBeVisible()
    await expect(
      canvas.getByRole("link", { name: "Show PR (opens in a new tab)" }),
    ).toHaveAttribute("href", pullUrl)
  },
})

/**
 * Line above the message box of a Workspace chat: the pull request is open, and
 * then the agent changed more files. Sync is the next step, and the link to the
 * pull request stays as the quieter button.
 */
export const PullRequestBehind = meta.story({
  args: { cta: cta({ sync: true, pullRequest: "show" }) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByText(
        "The pull request does not have your latest changes. Sync them to GitHub.",
      ),
    ).toBeVisible()
    await expect(canvas.getByRole("button", { name: syncName })).toBeEnabled()
  },
})

/**
 * Line above the message box of a Workspace chat, after the member pressed Sync
 * and the push failed. The line has the cause and the next step, and Sync stays
 * next to it for the next try.
 */
export const SyncFailed = meta.story({
  args: {
    cta: cta({
      sync: true,
      error:
        "Sync failed. The branch on GitHub has commits ctxpipe did not push. Ask the agent to fetch and rebase.",
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Ask the agent to fetch and rebase.",
    )
    await expect(canvas.getByRole("button", { name: syncName })).toBeEnabled()
    await expect(
      canvas.queryByText(/only in this chat/),
    ).not.toBeInTheDocument()
  },
})
