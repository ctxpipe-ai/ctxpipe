import { AuthFrame } from "@/components/Logo/Logo"
import {
  expectSkeletonMatchesLoaded,
  SkeletonMatchFrame,
} from "@/components/ui/skeletonMatchStory"
import { signedInHandlers } from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../.storybook/decorators/with-story-route"
import preview from "../../../.storybook/preview"
import {
  OAuthOrganizationSelector,
  OAuthOrganizationSelectorSkeleton,
} from "./OAuthOrganizationSelector"

const meta = preview.meta({
  title: "Components/Auth/OAuth Organization Selector",
  component: OAuthOrganizationSelector,
  // The route puts the organization step in the auth page frame.
  decorators: [
    (Story) => (
      <AuthFrame>
        <Story />
      </AuthFrame>
    ),
  ],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers)
  },
  parameters: {
    app: "root",
    layout: "fullscreen",
    review: { kind: "page" },
  },
})

/**
 * OAuth screen where a user picks the organization that a client connection
 * uses: the user has two organizations.
 */
export const MultipleOrganizations = meta.story({
  name: "Multiple organizations",
  parameters: {
    // The decorators need a router; the page lives at this path.
    storyRoute: {
      pattern: "flat",
      path: "/.auth/select-organization",
    } satisfies StoryRouteParams,
  },
  args: {
    organizations: [
      { id: "org_acme", name: "Acme Engineering", slug: "acme" },
      {
        id: "org_lakeside",
        name: "Lakeside Research",
        slug: "lakeside-research",
      },
    ],
    onContinue: () => undefined,
    onDeny: () => undefined,
  },
})

/**
 * OAuth organization choice while the organizations load: the skeleton above
 * the loaded screen, so the play can compare the two boxes.
 */
export const SkeletonMatchesLoaded = meta.story({
  parameters: {
    intent:
      "Catches an organization-choice loading panel that jumps when the list loads: the skeleton has the box of the loaded screen. Not for the choice.",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/select-organization",
    } satisfies StoryRouteParams,
  },
  args: {
    organizations: [
      { id: "org_north", name: "North Labs", slug: "north-labs" },
      { id: "org_harbor", name: "Harbor Systems", slug: "harbor-systems" },
    ],
    onContinue: () => undefined,
    onDeny: () => undefined,
  },
  render: (args) => (
    <SkeletonMatchFrame
      skeleton={<OAuthOrganizationSelectorSkeleton />}
      loaded={<OAuthOrganizationSelector {...args} />}
    />
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    await expectSkeletonMatchesLoaded(canvasElement)
  },
})

/**
 * OAuth organization choice on a phone while the organizations load: the
 * description wraps to more lines, and the skeleton keeps the box.
 */
export const SkeletonMatchesLoadedNarrow = meta.story({
  parameters: {
    intent:
      "Catches an organization-choice loading panel that jumps on a phone, where the description wraps to more lines. Not for the choice.",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/select-organization",
    } satisfies StoryRouteParams,
  },
  args: {
    organizations: [
      { id: "org_north", name: "North Labs", slug: "north-labs" },
      { id: "org_harbor", name: "Harbor Systems", slug: "harbor-systems" },
    ],
    onContinue: () => undefined,
    onDeny: () => undefined,
  },
  render: (args) => (
    <SkeletonMatchFrame
      className="max-w-sm"
      skeleton={<OAuthOrganizationSelectorSkeleton />}
      loaded={<OAuthOrganizationSelector {...args} />}
    />
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    await expectSkeletonMatchesLoaded(canvasElement)
  },
})
