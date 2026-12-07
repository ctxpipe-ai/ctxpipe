import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { AuthFrame } from "@/components/Logo/Logo"
import {
  expectSkeletonMatchesLoaded,
  SkeletonMatchFrame,
} from "@/components/ui/skeletonMatchStory"
import { signedInHandlers } from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../.storybook/decorators/with-story-route"
import preview from "../../../.storybook/preview"
import { OAuthConsent, OAuthConsentSkeleton } from "./OAuthConsent"

const organizations = [
  { id: "org_north", name: "North Labs", slug: "north-labs" },
  { id: "org_harbor", name: "Harbor Systems", slug: "harbor-systems" },
]

const meta = preview.meta({
  title: "Components/Auth/OAuth Consent",
  component: OAuthConsent,
  // The route puts the consent in the auth page frame.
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
    storyRoute: {
      pattern: "flat",
      path: "/.auth/consent",
    } satisfies StoryRouteParams,
    review: { kind: "page" },
  },
  args: {
    // A client that registered itself: a random ID and the name it gave.
    clientId: "kq3VbT0aYpL9mR2xWfN8cD5hJ7sE1uZo",
    clientName: "Claude Code",
    redirectTarget: "localhost",
    email: "maya.chen@northlabs.dev",
    scopes: ["ctxpipe:read", "ctxpipe:write", "offline_access"],
    organizations,
    defaultOrganizationIds: ["org_north"],
    onAllow: fn(),
    onDeny: fn(),
  },
})

/**
 * OAuth consent screen, where a user lets a client reach ctxpipe data: the user
 * ticked a second organization and allowed.
 */
export const ConsentOrgPicker = meta.story({
  parameters: {
    intent:
      "Catches an OAuth consent screen that does not tick the current organization, or does not send the chosen organizations on Allow. Not for scope text or sign-in.",
  },
  tags: ["required"],
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const north = await canvas.findByRole("checkbox", { name: /North Labs/ })
    const harbor = canvas.getByRole("checkbox", { name: /Harbor Systems/ })
    // The current org is ticked; the other org is not.
    await expect(north).toBeChecked()
    await expect(harbor).not.toBeChecked()
    await userEvent.click(harbor)
    await userEvent.click(canvas.getByRole("button", { name: "Allow access" }))
    await expect(args.onAllow).toHaveBeenCalledWith(
      ["ctxpipe:read", "offline_access"],
      ["org_north", "org_harbor"],
    )
  },
})

/**
 * OAuth consent screen, where a user lets a client reach ctxpipe data: no
 * organization is ticked, so Allow is disabled.
 */
export const ConsentNeedsOneOrg = meta.story({
  parameters: {
    visual: { allow: { contrast: "Text below WCAG AA on main (CTX-1278)." } },
    intent:
      "Catches consent that allows access with no organization selected. Allow stays disabled and shows a message. Not for scope choice or the organization list.",
  },
  tags: ["required"],
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: /North Labs/ }),
    )
    await expect(
      canvas.getByText("Select at least one organization."),
    ).toBeVisible()
    const allow = canvas.getByRole("button", { name: "Allow access" })
    await expect(allow).toBeDisabled()
    await userEvent.click(allow)
    await expect(args.onAllow).not.toHaveBeenCalled()
  },
})

/**
 * OAuth consent screen, where a user lets a client reach ctxpipe data: the user
 * ticked the write access after a first allow.
 */
export const ConsentWriteOffByDefault = meta.story({
  parameters: {
    intent:
      "Catches consent that grants write access by default. Write stays off until the user ticks it, then it joins the scopes. Not for organization choice.",
  },
  tags: ["required"],
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const write = await canvas.findByRole("checkbox", {
      name: /Also propose and record knowledge/,
    })
    await expect(write).not.toBeChecked()
    await userEvent.click(canvas.getByRole("button", { name: "Allow access" }))
    await expect(args.onAllow).toHaveBeenLastCalledWith(
      ["ctxpipe:read", "offline_access"],
      ["org_north"],
    )
    await userEvent.click(write)
    await userEvent.click(canvas.getByRole("button", { name: "Allow access" }))
    await expect(args.onAllow).toHaveBeenLastCalledWith(
      ["ctxpipe:read", "ctxpipe:write", "offline_access"],
      ["org_north"],
    )
  },
})

/**
 * OAuth consent screen, where a user lets a client reach ctxpipe data: the
 * client asks only for read access.
 */
export const ConsentReadOnly = meta.story({
  args: { scopes: ["ctxpipe:read"] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: "Allow access" }),
      ).toBeEnabled(),
    )
    await expect(
      canvas.queryByRole("checkbox", {
        name: /Also propose and record knowledge/,
      }),
    ).toBeNull()
  },
})

/**
 * OAuth consent screen of a person with one organization, who connects Claude
 * Code: the organization shows as a fact, with no check box, and Allow access
 * grants it.
 */
export const ConsentOneOrganization = meta.story({
  args: {
    organizations: organizations.slice(0, 1),
    defaultOrganizationIds: [],
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const allow = await canvas.findByRole("button", { name: "Allow access" })
    await expect(canvas.getByText("North Labs")).toBeVisible()
    await expect(
      canvas.queryByRole("checkbox", { name: /North Labs/ }),
    ).toBeNull()
    await userEvent.click(allow)
    await expect(args.onAllow).toHaveBeenCalledWith(
      ["ctxpipe:read", "offline_access"],
      ["org_north"],
    )
  },
})

/**
 * OAuth consent screen for a client that gave no name when it registered: the
 * title says "Connect an app", and the client ID below the actions is the
 * only other sign of the client.
 */
export const ConsentUnnamedClient = meta.story({
  args: { clientName: null },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      await canvas.findByRole("heading", { name: "Connect an app" }),
    ).toBeVisible()
    await expect(
      canvas.getByText("kq3VbT0aYpL9mR2xWfN8cD5hJ7sE1uZo"),
    ).toBeVisible()
  },
})

/**
 * OAuth consent screen, where a user lets a client reach ctxpipe data: the
 * client asks only for write access, and the user ticked it.
 */
export const ConsentWriteOnly = meta.story({
  args: { scopes: ["ctxpipe:write"] },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const allow = await canvas.findByRole("button", { name: "Allow access" })
    await expect(allow).toBeDisabled()
    await userEvent.click(
      canvas.getByRole("checkbox", {
        name: /Also propose and record knowledge/,
      }),
    )
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: "Allow access" }),
      ).toBeEnabled(),
    )
    await userEvent.click(allow)
    await expect(args.onAllow).toHaveBeenCalledWith(
      ["ctxpipe:write"],
      ["org_north"],
    )
  },
})

/**
 * OAuth consent screen, where a user lets a client reach ctxpipe data: the
 * organizations did not load, so Allow is disabled.
 */
export const ConsentOrgsUnavailable = meta.story({
  args: { organizations: [], defaultOrganizationIds: [] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByText("Could not load organizations")).toBeVisible(),
    )
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: "Allow access" }),
      ).toBeDisabled(),
    )
  },
})

/**
 * OAuth consent screen while the session and the organizations load: the
 * skeleton above the loaded screen, so the play can compare the two boxes.
 */
export const ConsentSkeletonMatchesLoaded = meta.story({
  parameters: {
    intent:
      "Catches a consent loading panel that jumps when the screen loads: the skeleton has the box of the loaded screen. Not for the consent choices.",
  },
  render: (args) => (
    <SkeletonMatchFrame
      skeleton={
        <OAuthConsentSkeleton
          clientId={args.clientId}
          scopes={args.scopes}
          redirectTarget={args.redirectTarget}
        />
      }
      loaded={<OAuthConsent {...args} />}
    />
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    await expectSkeletonMatchesLoaded(canvasElement)
  },
})

/**
 * OAuth consent screen on a phone while the session and the organizations
 * load: the texts wrap to more lines, and the skeleton keeps the box.
 */
export const ConsentSkeletonMatchesLoadedNarrow = meta.story({
  parameters: {
    intent:
      "Catches a consent loading panel that jumps on a phone, where the texts wrap to more lines. Not for the consent choices.",
  },
  render: (args) => (
    <SkeletonMatchFrame
      className="max-w-sm"
      skeleton={
        <OAuthConsentSkeleton
          clientId={args.clientId}
          scopes={args.scopes}
          redirectTarget={args.redirectTarget}
        />
      }
      loaded={<OAuthConsent {...args} />}
    />
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    await expectSkeletonMatchesLoaded(canvasElement)
  },
})
