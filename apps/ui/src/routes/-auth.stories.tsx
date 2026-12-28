import { useRouterState } from "@tanstack/react-router"
import { delay, HttpResponse, http } from "msw"
import { Toaster } from "sonner"
import { expect, userEvent, waitFor, within } from "storybook/test"

import {
  organizationFullWithOrgHandler,
  authConfigHandler,
  hostedAuthConfigHandler,
  organizationListEmptyHandler,
  organizationListHandler,
  organizationListWithOrgHandler,
  sessionSignedInHandler,
  sessionSignedOutHandler,
  signedInHandlers,
} from "@/mocks/handlers"

import type { StoryRouteParams } from "../../.storybook/decorators/with-story-route"
import preview from "../../.storybook/preview"
import {
  AuthViewPage,
  EmailVerificationSent,
  InviteAcceptSignUp,
} from "./[.]auth.$authView"
import { DeviceAuthorizationPage } from "./[.]auth.device"
import { ResetPasswordPage } from "./[.]auth.reset-password"
import { OAuthOrganizationSelectionRoutePage } from "./[.]auth.select-organization"
import { SignInRoutePage } from "./[.]auth.sign-in"

const meta = preview.meta({
  title: "Pages/Auth",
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
 * Device sign-in screen, where a user confirms the code of a CLI or agent: the
 * session and the device code are still loading.
 */
export const DeviceLoading = meta.story({
  tags: ["page"],
  render: () => <DeviceAuthorizationPage />,
  beforeEach: ({ msw }) => {
    // These handlers come after the session of the meta, so they win: the
    // session never loads.
    msw.use(
      authConfigHandler,
      http.get("*/.auth/api/v1/auth/get-session", async () => {
        await delay("infinite")
        return HttpResponse.json(null)
      }),
      // The device code request of the device plugin (`authClient.device`).
      http.get("*/.auth/api/v1/auth/device", async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
      // The org list of the user can load while the session loads.
      organizationListWithOrgHandler,
      organizationFullWithOrgHandler,
    )
  },
  parameters: {
    route: "/.auth/device",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/device",
      search: "?user_code=ABCD-1234",
    } satisfies StoryRouteParams,
  },
})

let deviceApprovals = 0

/**
 * Device sign-in screen opened from the CLI's link while signed in: the page
 * shows the request code and a warning to compare it with the terminal, and
 * waits for the person to press Approve or Deny. It never approves by itself.
 */
export const DevicePendingFromLink = meta.story({
  tags: ["page"],
  render: () => <DeviceAuthorizationPage />,
  beforeEach: ({ msw }) => {
    deviceApprovals = 0
    // The meta's handlers sign the user in.
    msw.use(
      authConfigHandler,
      http.get("*/.auth/api/v1/auth/device", () =>
        HttpResponse.json({ user_code: "ABCD1234", status: "pending" }),
      ),
      http.post("*/.auth/api/v1/auth/device/approve", () => {
        deviceApprovals += 1
        return HttpResponse.json({ success: true })
      }),
      organizationListWithOrgHandler,
      organizationFullWithOrgHandler,
    )
  },
  parameters: {
    route: "/.auth/device",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/device",
      search: "?user_code=ABCD-1234",
    } satisfies StoryRouteParams,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: "Approve" })).toBeVisible(),
    )
    await expect(canvas.getByRole("button", { name: "Deny" })).toBeVisible()
    await expect(canvas.getByText("ABCD1234")).toBeVisible()
    await expect(
      canvas.getByText(/Approve only if you started the sign-in/),
    ).toBeVisible()
    await expect(deviceApprovals).toBe(0)
  },
})

/**
 * Sign-in page, where a user signs in with email and password: the user is
 * signed out and the form is empty, with links to reset the password and to
 * sign up.
 */
export const SignIn = meta.story({
  tags: ["page"],
  name: "Sign-in",
  render: () => <SignInRoutePage />,
  beforeEach: ({ msw }) => {
    msw.use(sessionSignedOutHandler, organizationListEmptyHandler)
  },
  parameters: {
    route: "/.auth/sign-in",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/sign-in",
    } satisfies StoryRouteParams,
  },
})

/**
 * Sign-in screen, where a user signs in with email and password: the email is
 * not verified, so a notice toast says that a new link was sent. Better Auth
 * sends the link (`sendOnSignIn`) and answers 403, so the toast is a notice,
 * not an error.
 */
export const SignInUnverifiedEmail = meta.story({
  tags: ["page"],
  name: "Sign-in, unverified email",
  render: () => <SignInRoutePage />,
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
      sessionSignedOutHandler,
      organizationListEmptyHandler,
      organizationFullWithOrgHandler,
      http.post("*/.auth/api/v1/auth/sign-in/email", () =>
        HttpResponse.json(
          { code: "EMAIL_NOT_VERIFIED", message: "Email not verified" },
          { status: 403 },
        ),
      ),
    )
  },
  parameters: {
    route: "/.auth/sign-in",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/sign-in",
    } satisfies StoryRouteParams,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.type(
      await canvas.findByLabelText("Email"),
      "member@example.com",
    )
    await userEvent.type(canvas.getByLabelText("Password"), "password-1234")
    const login = canvas.getByRole("button", { name: "Sign in" })
    await userEvent.click(login)
    await waitFor(() =>
      expect(
        within(document.body)
          .getByText(
            "Verify your email to sign in. We sent a new link to your inbox.",
          )
          .closest("[data-sonner-toast]"),
      ).toHaveAttribute("data-type", "info"),
    )
    // End with the pointer and the focus off the button, so it has no focus
    // ring and its color is the idle one.
    await userEvent.unhover(login)
    login.blur()
  },
})

/**
 * Sign-up form of an organization invitation: the email already has an account,
 * so the form tells the user to sign in. Better Auth answers 422 on a PR
 * preview, and the form does not show that code.
 */
export const InviteAcceptAccountExists = meta.story({
  render: () => (
    <div className="mx-auto max-w-sm px-6 py-16">
      <InviteAcceptSignUp invitationId="invitation_1" />
    </div>
  ),
  beforeEach: ({ msw }) => {
    msw.use(
      // Wins over the signed-in session of the meta: the invitee is new here.
      hostedAuthConfigHandler,
      sessionSignedOutHandler,
      organizationListEmptyHandler,
      organizationFullWithOrgHandler,
      http.get("*/.auth/api/v1/public/invitations/:id", () =>
        HttpResponse.json({
          email: "member@example.com",
          organizationName: "Example Org",
        }),
      ),
      http.post("*/.auth/api/v1/auth/sign-up/email", () =>
        HttpResponse.json(
          {
            code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
            message: "User already exists. Use another email.",
          },
          { status: 422 },
        ),
      ),
    )
  },
  parameters: {
    review: { kind: "component" },
    storyRoute: {
      pattern: "flat",
      path: "/.auth/accept-invitation",
    } satisfies StoryRouteParams,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.type(await canvas.findByLabelText("Name"), "Member")
    // The form and the policies show at the same time.
    await expect(
      canvas.getByRole("link", { name: /^Acceptable Use Policy/ }),
    ).toBeVisible()
    await userEvent.type(canvas.getByLabelText("Password"), "password-1234")
    await userEvent.type(
      canvas.getByLabelText("Confirm password"),
      "password-1234",
    )
    await userEvent.click(
      canvas.getByRole("button", { name: "Create account" }),
    )
    await waitFor(() =>
      expect(
        canvas.getByText("You already have an account"),
      ).toBeInTheDocument(),
    )
    await expect(canvas.queryByText(/\b422\b/)).toBeNull()
    await expect(canvas.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      `/.auth/sign-in?redirectTo=${encodeURIComponent(
        "/.auth/accept-invitation?invitationId=invitation_1&email=member%40example.com",
      )}`,
    )
  },
})

/**
 * Reset password screen, which a reset email opens: the token is in the
 * address, and the form asks for a new password.
 */
export const ResetPassword = meta.story({
  tags: ["page"],
  name: "Reset password",
  // The form reads the token from window.location, not from the story router.
  // Without a token it leaves for sign-in.
  render: () => {
    const url = new URL(window.location.href)
    url.searchParams.set("token", "story-token")
    window.history.replaceState(null, "", url)
    return <ResetPasswordPage />
  },
  beforeEach: ({ msw }) => {
    msw.use(
      // Wins over the signed-in session of the meta: the user follows an email link.
      authConfigHandler,
      sessionSignedOutHandler,
      organizationListEmptyHandler,
      organizationFullWithOrgHandler,
    )
  },
  parameters: {
    route: "/.auth/reset-password",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/reset-password",
    } satisfies StoryRouteParams,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByLabelText("New Password")).toBeVisible(),
    )
  },
})

/**
 * OAuth page where a signed-in user picks the organization that an app such as
 * Claude can read: the user has two organizations and none is picked yet, so
 * Continue is off.
 */
export const SelectOrganization = meta.story({
  tags: ["page"],
  name: "Select organization",
  render: () => <OAuthOrganizationSelectionRoutePage />,
  beforeEach: ({ msw }) => {
    msw.use(
      authConfigHandler,
      sessionSignedInHandler({
        id: "user_storybook",
        onboardingCompletedAt: "2025-01-01T00:00:00.000Z",
      }),
      organizationListHandler([
        { id: "org_north", name: "North Labs", slug: "north-labs" },
        {
          id: "org_harbor",
          name: "Harbor Systems",
          slug: "harbor-systems",
        },
      ]),
      organizationFullWithOrgHandler,
    )
  },
  parameters: {
    route: "/.auth/select-organization",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/select-organization",
    } satisfies StoryRouteParams,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(
        canvas.getByRole("heading", { name: "Choose an organization" }),
      ).toBeVisible(),
    )
    await waitFor(() =>
      expect(canvas.getByRole("radio", { name: /North Labs/ })).toBeVisible(),
    )
    await waitFor(() =>
      expect(
        canvas.getByRole("radio", { name: /Harbor Systems/ }),
      ).toBeVisible(),
    )
  },
})

/**
 * Page after an email sign-up (`/.auth/email-verification`), opened in a way
 * that gives no address, for example from a new tab: the page says "Check
 * your email" with no address. A quieter line says how long the link works
 * and how to get a new one, and the last group is the link back to sign in.
 */
export const EmailVerificationSentPage = meta.story({
  tags: ["page"],
  name: "Email verification sent",
  render: () => <EmailVerificationSent />,
  parameters: {
    route: "/.auth/$authView",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/email-verification",
    } satisfies StoryRouteParams,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByRole("heading", { name: "Check your email" }),
    ).toBeVisible()
    await expect(
      canvas.getByText("We sent a link to your email address."),
    ).toBeVisible()
    await expect(
      canvas.getByRole("link", { name: "Back to sign in" }),
    ).toHaveAttribute("href", expect.stringMatching(/^\/\.auth\/sign-in/))
  },
})

/**
 * Sign-up page of hosted ctxpipe, where a new person makes an account: below
 * the form, one line links to the Terms and the Acceptable Use Policy. A
 * self-hosted deployment does not have this line.
 */
export const SignUpHosted = meta.story({
  tags: ["page"],
  name: "Sign-up, hosted",
  render: () => <AuthViewPage authView="sign-up" />,
  beforeEach: ({ msw }) => {
    msw.use(
      hostedAuthConfigHandler,
      sessionSignedOutHandler,
      organizationListEmptyHandler,
    )
  },
  parameters: {
    route: "/.auth/$authView",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/sign-up",
    } satisfies StoryRouteParams,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByRole("link", { name: /^Terms/ })).toHaveAttribute(
        "href",
        "https://www.ctxpipe.ai/legal/terms",
      ),
    )
    await expect(
      canvas.getByRole("link", { name: /^Acceptable Use Policy/ }),
    ).toHaveAttribute("href", "https://www.ctxpipe.ai/legal/acceptable-use")
  },
})

/**
 * Sign-up page when the config of the deployment did not load, so the page
 * does not know if the sign-up needs the policies: it says so and offers to
 * try again, and it has no form.
 */
export const SignUpLoadFailed = meta.story({
  tags: ["page"],
  name: "Sign-up, load failed",
  render: () => <AuthViewPage authView="sign-up" />,
  beforeEach: ({ msw }) => {
    msw.use(
      http.get("*/.auth/api/config", () =>
        HttpResponse.json({ error: "Bad request" }, { status: 400 }),
      ),
      sessionSignedOutHandler,
      organizationListEmptyHandler,
    )
  },
  parameters: {
    route: "/.auth/$authView",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/sign-up",
    } satisfies StoryRouteParams,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(
      () =>
        expect(canvas.getByText("We could not load the sign-up")).toBeVisible(),
      { timeout: 15_000 },
    )
    expect(canvas.queryByRole("textbox")).not.toBeInTheDocument()
  },
})

const signUpEmail = "jordan.lee@example.com"

/**
 * Page after an email sign-up, as the sign-up form opens it: "Check your
 * email" names the address that the link went to. The sign-up gives the
 * address in memory (the history state), never in the URL. This is the
 * common confirmation pattern of sign-up flows: the outcome as the title,
 * the address, then quieter help and the way back.
 */
export const EmailVerificationSentAfterSignUp = meta.story({
  tags: ["page"],
  name: "Email verification sent after sign-up",
  render: function Render() {
    const authView = useRouterState({
      select: (state) => state.location.pathname.split("/").at(-1) ?? "",
    })
    return <AuthViewPage authView={authView} />
  },
  // The toast of a sign-up would show here; the play checks that none does.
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
      // Wins over the signed-in session of the meta: a new person signs up.
      authConfigHandler,
      sessionSignedOutHandler,
      organizationListEmptyHandler,
      // With email verification on, Better Auth starts no session.
      http.post("*/.auth/api/v1/auth/sign-up/email", () =>
        HttpResponse.json({
          token: null,
          user: {
            id: "user_storybook",
            email: signUpEmail,
            name: "Jordan Lee",
            emailVerified: false,
            createdAt: "2026-12-09T00:00:00.000Z",
            updatedAt: "2026-12-09T00:00:00.000Z",
          },
        }),
      ),
    )
  },
  parameters: {
    route: "/.auth/$authView",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/sign-up",
      alsoAt: ["/.auth/email-verification"],
    } satisfies StoryRouteParams,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.type(await canvas.findByLabelText("Name"), "Jordan Lee")
    // This deployment has no early-access gate, as a self-hosted one: our
    // policies do not apply to it.
    expect(canvas.queryByText(/By signing up/)).toBeNull()
    await userEvent.type(canvas.getByLabelText("Email"), signUpEmail)
    await userEvent.type(canvas.getByLabelText("Password"), "password-1234")
    await userEvent.click(
      canvas.getByRole("button", { name: /create an account|sign up/i }),
    )
    await waitFor(() =>
      expect(
        canvas.getByRole("heading", { name: "Check your email" }),
      ).toBeVisible(),
    )
    await expect(
      canvas.getByText(
        (_, element) =>
          element?.tagName === "DIV" &&
          element.textContent === `We sent a link to ${signUpEmail}`,
      ),
    ).toBeVisible()
    // The page says it; the sign-up sends no toast.
    await waitFor(() =>
      expect(
        within(document.body).queryByText("Check your email for the link."),
      ).toBeNull(),
    )
  },
})
