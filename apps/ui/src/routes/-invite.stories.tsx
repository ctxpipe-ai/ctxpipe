import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { delay, HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, userEvent, waitFor, within } from "storybook/test"

import { Button } from "@/components/ui/Button"
import {
  hostedAuthConfigHandler,
  organizationListEmptyHandler,
  sessionSignedOutHandler,
  signedInHandlers,
} from "@/mocks/handlers"

import type { StoryRouteParams } from "../../.storybook/decorators/with-story-route"
import preview from "../../.storybook/preview"
import { InvitePage } from "./invite.$token"

// The shape of an invite token of the CRM; the page sends it to the backend
// and never reads it.
const token =
  "v1.eyJpZCI6IjJmMWQ2YzFlLTViN2EtNWMzZS05ZDRmLTBhMWIyYzNkNGU1ZiIsImV4cCI6MTc2Nzk2MDAwMH0.c2lnbmF0dXJl"
const inviteCheck = "*/.auth/api/v1/public/early-access-invite"
// The invite email of the CRM puts the invited address in the fragment of the
// link (CTX-2014). The page reads it from window.location, not from the story
// router.
const invitedEmail = "jane.doe+invite@example.com"
const emailFragment = `#email=${encodeURIComponent(invitedEmail)}`

const meta = preview.meta({
  title: "Pages/Invite",
  tags: ["page"],
  render: () => <InvitePage token={token} />,
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers)
    // These come after the handlers of the signed-in user, so they win: the
    // person is signed out, and hosted ctxpipe offers GitHub and Atlassian.
    msw.use(
      sessionSignedOutHandler,
      organizationListEmptyHandler,
      hostedAuthConfigHandler,
    )
  },
  parameters: {
    app: "root",
    layout: "fullscreen",
    route: "/invite/$token",
    storyRoute: {
      pattern: "flat",
      path: `/invite/${token}`,
    } satisfies StoryRouteParams,
    review: { kind: "page" },
  },
})

/**
 * Invite page of hosted ctxpipe, which a person opens from the invite email
 * of the early access: the invite is valid, so the page says "You're invited"
 * and offers the sign-up with email, GitHub or Atlassian.
 */
export const Valid = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(http.post(inviteCheck, () => HttpResponse.json({ valid: true })))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: /GitHub/ })).toBeVisible(),
    )
    await expect(canvas.getByText("You're invited")).toBeVisible()
    await expect(
      canvas.getByRole("button", { name: /Atlassian/ }),
    ).toBeVisible()
    await expect(canvas.getByLabelText("Email")).toBeVisible()
    await expect(canvas.getByLabelText("Email")).toHaveValue("")
    await expect(
      canvas.getByRole("link", { name: /^Acceptable Use Policy/ }),
    ).toBeVisible()
  },
})

/**
 * Invite page of a valid invite link with the invited address in its fragment:
 * the email field starts with that address, and the person can change it.
 * The page removes the fragment from the address bar, so the address does not
 * stay in the URL.
 */
export const PrefilledEmail = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(http.post(inviteCheck, () => HttpResponse.json({ valid: true })))
    window.history.replaceState(null, "", emailFragment)
    return () => window.history.replaceState(null, "", "#")
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    // Without the patch of better-auth-ui (`defaultEmail` of AuthView), the
    // field stays empty and this fails.
    await waitFor(() =>
      expect(canvas.getByLabelText("Email")).toHaveValue(invitedEmail),
    )
    // The fragment goes; the path and the query of the page stay.
    await expect(window.location.hash).toBe("")
    await expect(window.location.search).toContain("viewMode=story")
    // The person can change the address. The play ends on the prefilled
    // address, so the screenshot shows the state of this story.
    await userEvent.type(canvas.getByLabelText("Email"), "x")
    await waitFor(() =>
      expect(canvas.getByLabelText("Email")).toHaveValue(`${invitedEmail}x`),
    )
    await userEvent.type(canvas.getByLabelText("Email"), "{Backspace}")
    await waitFor(() =>
      expect(canvas.getByLabelText("Email")).toHaveValue(invitedEmail),
    )
  },
})

/**
 * Invite page of an invite link that expired, was used for an account, was
 * revoked, or is not valid: the page says that the invite is no longer valid and why. The
 * action is to contact the ctxpipe team for a new link, and a person who
 * already has an account can sign in.
 */
export const NoLongerValid = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(http.post(inviteCheck, () => HttpResponse.json({ valid: false })))
    window.history.replaceState(null, "", emailFragment)
    return () => window.history.replaceState(null, "", "#")
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByText("This invite is no longer valid")).toBeVisible(),
    )
    await expect(
      canvas.getByRole("link", { name: "Contact us" }),
    ).toHaveAttribute("href", expect.stringMatching(/^mailto:/))
    await expect(canvas.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      "/.auth/sign-in",
    )
    // The fragment of the link goes, also when the invite is no longer valid.
    await expect(window.location.hash).toBe("")
    await expect(canvasElement).not.toHaveTextContent(invitedEmail)
  },
})

/**
 * Invite page that a person leaves and opens again after an operator revoked
 * the invite: the second visit checks the invite again and says that it is no
 * longer valid (CTX-2160).
 */
export const RevokedBetweenVisits = meta.story({
  render: function Visits() {
    const [open, setOpen] = useState(true)
    // The app's cache: the client of Storybook keeps nothing after a visit.
    const [client] = useState(() => new QueryClient())
    return (
      <QueryClientProvider client={client}>
        <Button onPress={() => setOpen(!open)}>
          {open ? "Leave" : "Come back"}
        </Button>
        {open && <InvitePage token={token} />}
      </QueryClientProvider>
    )
  },
  beforeEach: ({ msw }) => {
    let checks = 0
    msw.use(
      http.post(inviteCheck, () =>
        HttpResponse.json({ valid: checks++ === 0 }),
      ),
    )
  },
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as NoLongerValid.",
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByText("You're invited")).toBeVisible(),
    )
    await userEvent.click(canvas.getByRole("button", { name: "Leave" }))
    await userEvent.click(canvas.getByRole("button", { name: "Come back" }))
    await waitFor(() =>
      expect(canvas.getByText("This invite is no longer valid")).toBeVisible(),
    )
  },
})

/**
 * Invite page while the backend checks the invite of the link: a skeleton
 * holds the place of the sign-up card.
 */
export const Checking = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.post(inviteCheck, async () => {
        await delay("infinite")
        return HttpResponse.json({ valid: true })
      }),
    )
  },
})

/**
 * Invite page when the check of the invite failed (the backend did not
 * answer): a warning asks the person to try again.
 */
export const CheckFailed = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.post(inviteCheck, () =>
        HttpResponse.json({ error: "unavailable" }, { status: 503 }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(
      () =>
        expect(
          canvas.getByText("We could not check your invite"),
        ).toBeVisible(),
      { timeout: 5000 },
    )
  },
})
