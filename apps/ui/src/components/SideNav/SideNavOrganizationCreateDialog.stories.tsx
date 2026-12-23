import { useRouterState } from "@tanstack/react-router"
import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, userEvent, waitFor, within } from "storybook/test"

import {
  organizationCreateSuccessHandler,
  organizationSetActiveHandler,
  signedInHandlers,
} from "@/mocks/handlers"

import {
  EARLY_ACCESS_ORGANIZATION_APPROVAL,
  EARLY_ACCESS_ORGANIZATION_APPROVAL_MESSAGE,
  EARLY_ACCESS_ORGANIZATION_LIMIT,
  EARLY_ACCESS_ORGANIZATION_LIMIT_MESSAGE,
} from "../../../../../shared/early-access.js"
import type { StoryRouteParams } from "../../../.storybook/decorators/with-story-route"
import preview from "../../../.storybook/preview"
import { SideNavOrganizationCreateDialog } from "./SideNavOrganizationCreateDialog"

const meta = preview.meta({
  title: "App/SideNav/Create organization",
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers)
  },
  parameters: {
    app: "root",
    layout: "fullscreen",
    storyRoute: {
      pattern: "orgIndex",
      orgSlug: "acme",
    } satisfies StoryRouteParams,
    review: { kind: "component" },
  },
})

/** The dialog, with the current path so a play can see where it went. */
function CreateOrganizationPage() {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  })
  const [open, setOpen] = useState(true)
  return (
    <>
      <p>At {pathname}</p>
      <SideNavOrganizationCreateDialog isOpen={open} onOpenChange={setOpen} />
    </>
  )
}

const userOnboardingCompleted = { value: false }

/**
 * Dialog where a signed-in user creates another organization: the user edits
 * the slug, creates the org, and the app opens its Home with the Get started
 * guide. The slug follows the name until the user edits it. There is no
 * separate setup page.
 */
export const CreateOpensHome = meta.story({
  tags: ["required"],
  render: () => <CreateOrganizationPage />,
  beforeEach: ({ msw }) => {
    msw.use(
      organizationCreateSuccessHandler(),
      organizationSetActiveHandler(),
      http.post("*/api/v1/onboarding/user/complete", () => {
        userOnboardingCompleted.value = true
        return HttpResponse.json({ completedAt: new Date().toISOString() })
      }),
    )

    userOnboardingCompleted.value = false
  },
  parameters: {
    visual: {
      skip: "Behavior test: it ends on a story route marker, which the product does not render.",
    },
    intent:
      "Catches organization creation that does not open the new organization home, or that marks the user's own onboarding as complete. Not for form validation or slug rules.",
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const body = within(canvasElement.ownerDocument.body)
    await canvas.findByText("At /acme")
    await userEvent.type(
      await body.findByRole("textbox", { name: "Organization name" }),
      "Beta Team",
    )
    const slug = body.getByRole("textbox", { name: "Slug URL" })
    await expect(slug).toHaveValue("beta-team")
    await userEvent.clear(slug)
    await userEvent.type(slug, "beta")
    await userEvent.click(
      body.getByRole("button", { name: "Create organization" }),
    )
    await canvas.findByText("At /beta")
    // The guide of the new organization counts from its creation, so the
    // user's own onboarding date stays as it is.
    expect(userOnboardingCompleted.value).toBe(false)
  },
})

/**
 * Dialog where a signed-in user of hosted ctxpipe creates a second
 * organization during the early access: the backend refuses it, and the
 * dialog says that each account can create one organization, with the
 * address to contact.
 */
export const EarlyAccessLimit = meta.story({
  render: () => (
    <SideNavOrganizationCreateDialog isOpen onOpenChange={() => {}} />
  ),
  beforeEach: ({ msw }) => {
    // Better Auth's answer to the gate's refusal (apps/backend early-access.ts).
    msw.use(
      http.post("*/.auth/api/v1/auth/organization/create", () =>
        HttpResponse.json(
          {
            code: EARLY_ACCESS_ORGANIZATION_LIMIT,
            message: EARLY_ACCESS_ORGANIZATION_LIMIT_MESSAGE,
          },
          { status: 403 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.type(
      await body.findByRole("textbox", { name: "Organization name" }),
      "Second Team",
    )
    await userEvent.click(
      body.getByRole("button", { name: "Create organization" }),
    )
    await waitFor(() =>
      expect(
        body.getByText(/each account can create one organization/),
      ).toBeVisible(),
    )
    await expect(
      body.getByRole("link", { name: /@ctxpipe\.ai$/ }),
    ).toHaveAttribute("href", expect.stringMatching(/^mailto:/))
  },
})

/**
 * Dialog where a member of hosted ctxpipe, who came through an organization
 * invitation during the early access, creates an own organization: the
 * backend refuses it, and the dialog says that this account can only join
 * organizations, with the address to contact.
 */
export const EarlyAccessNotApproved = meta.story({
  render: () => (
    <SideNavOrganizationCreateDialog isOpen onOpenChange={() => {}} />
  ),
  beforeEach: ({ msw }) => {
    msw.use(
      http.post("*/.auth/api/v1/auth/organization/create", () =>
        HttpResponse.json(
          {
            code: EARLY_ACCESS_ORGANIZATION_APPROVAL,
            message: EARLY_ACCESS_ORGANIZATION_APPROVAL_MESSAGE,
          },
          { status: 403 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.type(
      await body.findByRole("textbox", { name: "Organization name" }),
      "Platform Team",
    )
    await userEvent.click(
      body.getByRole("button", { name: "Create organization" }),
    )
    await waitFor(() =>
      expect(
        body.getByText(/your account can join organizations but not create/),
      ).toBeVisible(),
    )
    await expect(
      body.getByRole("link", { name: /@ctxpipe\.ai$/ }),
    ).toHaveAttribute("href", expect.stringMatching(/^mailto:/))
  },
})
