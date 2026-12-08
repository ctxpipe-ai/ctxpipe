import { expect, within } from "storybook/test"

import preview from "../../../.storybook/preview"
import { EarlyAccessWaitlistPage } from "../../routes/[.]auth.$authView"

const meta = preview.meta({
  title: "Pages/Auth/Early access waitlist",
  tags: ["page"],
  parameters: {
    layout: "fullscreen",
    route: "/.auth/$authView",
    review: { kind: "page" },
  },
})

/**
 * Waitlist page of hosted ctxpipe (`/.auth/early-access`): the early-access
 * gate refused a sign-up with email, GitHub or Google without an invite. The
 * page says that ctxpipe is in early access and that a new address is on the
 * waitlist, in words that also fit an address that already has an account.
 * Below it are the next steps, and the action is Sign in, for a person who
 * already has an account.
 */
export const OnTheWaitlist = meta.story({
  render: () => <EarlyAccessWaitlistPage />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(
      canvas.getByRole("heading", { name: "ctxpipe is in early access" }),
    ).toBeVisible()
    await expect(canvas.getByText(/you're on the waitlist/)).toBeVisible()
    await expect(
      canvas.getByRole("link", { name: "Contact us" }),
    ).toHaveAttribute("href", expect.stringMatching(/^mailto:/))
    await expect(canvas.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      "/.auth/sign-in",
    )
  },
})
