import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useParams } from "@tanstack/react-router"
import { HttpResponse, http } from "msw"
import { type ReactNode, useState } from "react"
import { Toaster } from "sonner"
import { expect, userEvent, waitFor, within } from "storybook/test"

import { PageBodySkeleton } from "@/components/ui/Skeleton"
import { organizationBillingOptions } from "@/features/organization/organizationBilling"
import { authConfigQuery } from "@/lib/useGetAuthConfig"
import {
  orgApiKeysListEmptyHandler,
  orgApiKeysListForbiddenHandler,
  orgApiKeysListPopulatedHandler,
  organizationFullWithOrgHandler,
  organizationInvitationsHandler,
  organizationListWithOrgHandler,
  organizationMembersHandler,
  organizationPermissionHandler,
  signedInHandlers,
} from "@/mocks/handlers"
import { sideNavHandlers } from "@/mocks/workspace-handlers"
import { workspaceIngestionHandlers } from "@/mocks/workspace-ingestion-handlers"
import { activeMemberRoleHandler } from "@/mocks/workspace-sources-handlers"

import { INVITATION_EMAIL_LIMIT_MESSAGE } from "../../../../shared/invitation-email-limit.js"
import type { StoryRouteParams } from "../../.storybook/decorators/with-story-route"
import preview from "../../.storybook/preview"
import {
  OrganizationSettingsBody,
  OrganizationSettingsShell,
} from "./$orgSlug.organization.$organizationView"

const meta = preview.meta({
  title: "Pages/Organization settings",
  component: OrganizationSettingsBody,
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, ...workspaceIngestionHandlers({}))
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
  args: {
    orgSlug: "acme",
    organizationView: "api-keys",
    organizationId: "org_storybook",
  },
})

/**
 * Organization settings page with the org shell, where an admin manages the
 * organization: the Settings view is open, with the org shell, the settings
 * frame and the sub-menu.
 */
export const Settings = meta.story({
  tags: ["page"],
  args: {
    organizationView: "settings",
  },
  beforeEach: ({ msw }) => {
    msw.use(
      organizationListWithOrgHandler,
      organizationFullWithOrgHandler,
      // The admin may change the org.
      organizationPermissionHandler(true),
      ...sideNavHandlers(),
    )
  },
  parameters: {
    app: "org",
    review: { kind: "page" },
    route: "/$orgSlug/organization/$organizationView",
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    // The nav shows after the organization loads.
    const nav = await canvas.findByRole("navigation", {
      name: "Organization settings",
    })
    await expect(nav).toHaveTextContent("Settings")
    await expect(nav).toHaveTextContent("Members")
    await expect(nav).toHaveTextContent("API Keys")
  },
})

/**
 * Body of the organization settings page, where an admin manages the org API
 * keys: the org has no API keys yet.
 */
export const ApiKeysEmpty = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      organizationListWithOrgHandler,
      organizationFullWithOrgHandler,
      orgApiKeysListEmptyHandler,
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    // The nav shows after the organization loads.
    const nav = await canvas.findByRole("navigation", {
      name: "Organization settings",
    })
    await expect(nav).toHaveTextContent("API Keys")
    await waitFor(() =>
      expect(canvas.getByText("No organization keys")).toBeVisible(),
    )
  },
})

/**
 * Body of the organization settings page, where an admin manages the org API
 * keys: the org has a list of API keys.
 */
export const ApiKeysPopulated = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      organizationListWithOrgHandler,
      organizationFullWithOrgHandler,
      orgApiKeysListPopulatedHandler,
    )
  },
})

/**
 * Body of the organization settings page, where an admin manages the org API
 * keys: the user is a member and may not see the keys.
 */
export const ApiKeysMemberForbidden = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      organizationListWithOrgHandler,
      organizationFullWithOrgHandler,
      orgApiKeysListForbiddenHandler,
    )
  },
})

const subPageHandlers = [
  organizationListWithOrgHandler,
  organizationFullWithOrgHandler,
  orgApiKeysListEmptyHandler,
  organizationPermissionHandler(true),
  organizationMembersHandler(1),
  organizationInvitationsHandler([]),
]

/** The frame that every sub-page and the loading state share. */
function expectedFrame(canvasElement: HTMLElement) {
  const main = canvasElement.querySelector("main")
  if (!main) throw new Error("Organization settings frame is missing")
  const rem = Number.parseFloat(
    getComputedStyle(canvasElement.ownerDocument.documentElement).fontSize,
  )
  const main_ = main.getBoundingClientRect()
  const padding = Number.parseFloat(getComputedStyle(main).paddingLeft)
  const title = main.querySelector("h1")?.getBoundingClientRect()
  const nav = main.querySelector("nav")?.getBoundingClientRect()
  return {
    // `max-w-4xl` is 56rem.
    mainWidth: Math.min(56 * rem, canvasElement.ownerDocument.body.clientWidth),
    actualMainWidth: main_.width,
    titleLeft: main_.left + padding,
    title,
    nav,
  }
}

function expectSharedFrame(canvasElement: HTMLElement) {
  const frame = expectedFrame(canvasElement)
  expect(frame.actualMainWidth).toBeCloseTo(frame.mainWidth, 0)
  expect(frame.title?.left).toBeCloseTo(frame.titleLeft, 0)
  expect(frame.nav?.left).toBeCloseTo(frame.titleLeft, 0)
}

/**
 * Body of the organization settings page, with a sub-menu for each view: the
 * user moved from Settings to Members to API Keys and back to Settings. The
 * play proves that the title and the sub-menu stay in the same position.
 */
export const SubPagesKeepOnePosition = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(...subPageHandlers)
  },
  parameters: {
    storyRoute: {
      pattern: "orgOrganizationView",
      orgSlug: "acme",
      view: "settings",
    } satisfies StoryRouteParams,
  },
  render: (args) => {
    // oxlint-disable-next-line react-hooks/rules-of-hooks -- a Storybook render function, not a component
    const { organizationView } = useParams({ strict: false })
    return (
      <OrganizationSettingsBody
        {...args}
        organizationView={organizationView ?? args.organizationView}
      />
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await document.fonts.ready
    const measure = () => {
      const title = canvas.getByRole("heading", { level: 1 })
      const nav = canvas.getByRole("navigation", {
        name: "Organization settings",
      })
      const box = (el: Element) => {
        const { left, top, width } = el.getBoundingClientRect()
        return { left, top, width }
      }
      return { title: box(title), nav: box(nav) }
    }
    let first: ReturnType<typeof measure> | undefined
    for (const label of ["Settings", "Members", "API Keys", "Settings"]) {
      if (first) {
        await userEvent.click(
          within(
            canvas.getByRole("navigation", { name: "Organization settings" }),
          ).getByRole("link", { name: label }),
        )
      }
      // The active link and the page body show that the sub-page has loaded.
      await waitFor(() => {
        expect(
          within(
            canvas.getByRole("navigation", { name: "Organization settings" }),
          ).getByRole("link", { name: label }),
        ).toHaveAttribute("aria-current", "page")
        expect(canvas.queryByText("Loading organization settings")).toBeNull()
        expectSharedFrame(canvasElement)
        if (label === "API Keys") {
          expect(canvas.getByText("No organization keys")).toBeVisible()
        }
      })
      await waitFor(() => {
        const now = measure()
        first ??= now
        expect(now).toEqual(first)
      })
    }
  },
})

/**
 * Frame of the organization settings page, with the title and the sub-menu: the
 * Members view is still loading and shows a skeleton. The loading state uses
 * the same frame as the loaded views.
 */
export const LoadingKeepsFrame = meta.story({
  args: { organizationView: "members" },
  render: (args) => (
    <OrganizationSettingsShell
      orgSlug={args.orgSlug}
      current={args.organizationView}
    >
      <PageBodySkeleton label="Loading organization settings" />
    </OrganizationSettingsShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await document.fonts.ready
    await canvas.findByText("Loading organization settings")
    await waitFor(() => expectSharedFrame(canvasElement))
  },
})

/**
 * Invite dialog of the Members view, where an owner invites a teammate by
 * email: the organization sent its 50 invitation emails of the day, so the
 * backend refused the invitation, and an error toast says why.
 */
export const InvitationEmailLimit = meta.story({
  args: { organizationView: "members" },
  decorators: [
    (Story) => (
      <>
        <Story />
        <Toaster richColors position="top-center" />
      </>
    ),
  ],
  beforeEach: ({ msw }) => {
    msw.use(
      ...subPageHandlers,
      // The refusal of apps/backend invitation-email-limit.ts.
      http.post("*/.auth/api/v1/auth/organization/invite-member", () =>
        HttpResponse.json(
          {
            message: INVITATION_EMAIL_LIMIT_MESSAGE,
          },
          { status: 429 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("button", { name: "Invite Member" }),
    )
    const dialog = within(await body.findByRole("dialog"))
    await userEvent.type(
      dialog.getByRole("textbox", { name: "Email" }),
      // Enter keeps the focus in the field, so the screenshot is stable.
      "jordan.lee@example.com{Enter}",
    )
    await waitFor(() =>
      expect(body.getByText(INVITATION_EMAIL_LIMIT_MESSAGE)).toBeVisible(),
    )
  },
})

const billingConfigHandler = http.get("*/.auth/api/config", () =>
  HttpResponse.json({ providers: [], billing: true }),
)

const billingStatusHandler = http.get("*/acme/api/v1/billing/status", () =>
  HttpResponse.json({ enabled: true }),
)

/**
 * Sub-menu of the organization settings page, where an admin opens the billing
 * page: billing applies to the organization, so the sub-menu ends with
 * Billing.
 */
export const BillingForAdmin = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      ...subPageHandlers,
      billingConfigHandler,
      billingStatusHandler,
      activeMemberRoleHandler("admin"),
    )
  },
  play: async ({ canvasElement }) => {
    const billing = await within(canvasElement).findByRole("link", {
      name: "Billing",
    })
    await expect(billing).toHaveAttribute("href", "/acme/api/v1/billing")
    // The billing service refuses a visit with no Referer of the app.
    await expect(billing).not.toHaveAttribute("rel")
    await expect(billing).not.toHaveAttribute("referrerpolicy")
    await expect(document.querySelector('meta[name="referrer"]')).toBeNull()
  },
})

/**
 * A story whose config, member role and billing status are in the query cache from the first
 * render, so the absence of the Billing link does not depend on a request.
 */
const withBillingState = (state: {
  billing: boolean
  role: string
  organizationBilling: boolean
}) =>
  function BillingState(Story: () => ReactNode) {
    const [client] = useState(() => {
      const client = new QueryClient({
        defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
      })
      client.setQueryData(authConfigQuery.queryKey, {
        billing: state.billing,
      })
      client.setQueryData(["organization-member-role", "acme"], {
        role: state.role,
      })
      client.setQueryData(organizationBillingOptions("acme").queryKey, {
        enabled: state.organizationBilling,
      })
      return client
    })
    return (
      <QueryClientProvider client={client}>
        <Story />
      </QueryClientProvider>
    )
  }

async function expectNoBilling(canvasElement: HTMLElement) {
  const nav = within(
    await within(canvasElement).findByRole("navigation", {
      name: "Organization settings",
    }),
  )
  await expect(nav.getByRole("link", { name: "API Keys" })).toBeVisible()
  await expect(nav.queryByRole("link", { name: "Billing" })).toBeNull()
}

/**
 * Sub-menu of the organization settings page, for a member: the deployment has
 * a billing service, but only an owner or an admin gets the Billing link.
 */
export const BillingHiddenForMember = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as ApiKeysEmpty.",
    },
  },
  decorators: [
    withBillingState({
      billing: true,
      role: "member",
      organizationBilling: true,
    }),
  ],
  beforeEach: ({ msw }) => {
    msw.use(...subPageHandlers)
  },
  play: ({ canvasElement }) => expectNoBilling(canvasElement),
})

/**
 * Sub-menu of the organization settings page, for an owner: the deployment has
 * a billing service, but billing is off for this organization, so there is no
 * Billing link.
 */
export const BillingOffForOrganization = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as ApiKeysEmpty.",
    },
  },
  decorators: [
    withBillingState({
      billing: true,
      role: "owner",
      organizationBilling: false,
    }),
  ],
  beforeEach: ({ msw }) => {
    msw.use(...subPageHandlers)
  },
  play: ({ canvasElement }) => expectNoBilling(canvasElement),
})

/**
 * Sub-menu of the organization settings page, for an owner: the deployment has
 * no billing service, as each self-hosted one, so there is no Billing link.
 */
export const BillingOff = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as ApiKeysEmpty.",
    },
  },
  decorators: [
    withBillingState({
      billing: false,
      role: "owner",
      organizationBilling: true,
    }),
  ],
  beforeEach: ({ msw }) => {
    msw.use(...subPageHandlers)
  },
  play: ({ canvasElement }) => expectNoBilling(canvasElement),
})
