import {
  expectSkeletonMatchesLoaded,
  SkeletonMatchFrame,
} from "@/components/ui/skeletonMatchStory"

import preview from "../../../.storybook/preview"
import { GithubWorkspaceDestination } from "./GithubWorkspaceDestination"
import { createdWorkspace, docsWorkspace } from "./workspace-fixtures"

const meta = preview.meta({
  title: "Components/Workspaces/GithubDestination",
  component: GithubWorkspaceDestination,
  decorators: [
    (Story) => (
      <div className="mx-auto w-full max-w-xl px-6">
        <Story />
      </div>
    ),
  ],
  parameters: { review: { kind: "component" } },
  args: {
    onCreateWorkspace: () => undefined,
    onSelectWorkspace: () => undefined,
    onOpenConnectors: () => undefined,
    onRetry: () => undefined,
  },
})

/**
 * The GitHub setup card after a user connects GitHub. The list of
 * Workspaces still loads before the user can choose one.
 */
export const Loading = meta.story({
  args: {
    status: "loading",
    workspaces: [],
  },
})

/**
 * The GitHub setup card after a user connects GitHub. The Workspace list
 * failed to load, so the user can try again.
 */
export const LoadError = meta.story({
  args: {
    status: "error",
    workspaces: [],
  },
})

/**
 * After a user connects GitHub, the setup card lists two Workspaces.
 * Each row opens the settings of a Workspace.
 */
export const Populated = meta.story({
  args: {
    status: "ready",
    workspaces: [docsWorkspace, createdWorkspace],
  },
})

/**
 * Loading skeleton of the GitHub destination, next to its loaded list of three
 * Workspaces. The skeleton and the list must have the same size.
 */
export const LoadingSkeletonMatches = meta.story({
  parameters: {
    intent:
      "Catches a workspace destination skeleton whose size differs from the loaded list. This causes layout shift. Not for workspace data or selection.",
  },
  tags: ["required"],
  args: {
    status: "loading",
    workspaces: [],
  },
  render: (args) => (
    <SkeletonMatchFrame
      skeleton={<GithubWorkspaceDestination {...args} status="loading" />}
      loaded={
        <GithubWorkspaceDestination
          {...args}
          status="ready"
          workspaces={[
            docsWorkspace,
            createdWorkspace,
            {
              ...docsWorkspace,
              id: "ws_platform",
              slug: "platform",
              displayName: "Platform",
              workspaceRepositoryUrl: "https://github.com/acme/platform",
            },
          ]}
        />
      }
    />
  ),
  play: async ({ canvasElement }) => {
    await expectSkeletonMatchesLoaded(canvasElement)
  },
})
