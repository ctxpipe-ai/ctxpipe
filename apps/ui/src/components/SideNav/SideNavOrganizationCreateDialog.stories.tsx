import type { StoryContext } from "@storybook/react-vite"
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

/** The dialog after the early-access gate of the backend refused the create. */
function refusedCreate(code: string, message: string) {
  return {
    render: () => (
      <SideNavOrganizationCreateDialog isOpen onOpenChange={() => {}} />
    ),
    beforeEach: ({ msw }: StoryContext) => {
      // Better Auth's answer to the gate's refusal (apps/backend early-access.ts).
      msw.use(
        http.post("*/.auth/api/v1/auth/organization/create", () =>
          HttpResponse.json({ code, message }, { status: 403 }),
        ),
      )
    },
    play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
      const body = within(canvasElement.ownerDocument.body)
      await userEvent.type(
        await body.findByRole("textbox", { name: "Organization name" }),
        "Platform Team",
      )
      await userEvent.click(
        body.getByRole("button", { name: "Create organization" }),
      )
      await waitFor(() => expect(body.getByText(message)).toBeVisible())
      // The same request would fail again, so the form is gone.
      expect(body.queryByRole("textbox")).not.toBeInTheDocument()
      await expect(
        body.getByRole("link", { name: "Contact us" }),
      ).toHaveAttribute("href", expect.stringMatching(/^mailto:/))
    },
  }
}

/**
 * Dialog after a signed-in user of hosted ctxpipe tried to create a second
 * organization during the early access: the backend refused it. The dialog
 * says that each account can create one organization, and offers to contact
 * the ctxpipe team.
 */
export const EarlyAccessLimit = meta.story(
  refusedCreate(
    EARLY_ACCESS_ORGANIZATION_LIMIT,
    EARLY_ACCESS_ORGANIZATION_LIMIT_MESSAGE,
  ),
)

/**
 * Dialog after a member of hosted ctxpipe, who came through an organization
 * invitation during the early access, tried to create an organization: the
 * backend refused it. The dialog says that this account can only join
 * organizations, and offers to contact the ctxpipe team.
 */
export const EarlyAccessNotApproved = meta.story(
  refusedCreate(
    EARLY_ACCESS_ORGANIZATION_APPROVAL,
    EARLY_ACCESS_ORGANIZATION_APPROVAL_MESSAGE,
  ),
)
