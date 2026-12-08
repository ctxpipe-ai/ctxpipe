import { expect, within } from "storybook/test"

import preview from "../../../.storybook/preview"
import { EarlyAccessWaitlistPage } from "../../routes/[.]auth.$authView"

const meta = preview.meta({
  title: "Pages/Auth/Early access waitlist",
  parameters: {
    layout: "fullscreen",
    review: { kind: "page" },
  },
})

/**
 * Waitlist page of hosted ctxpipe (`/.auth/early-access`): a person signed up
 * with email, GitHub or Google without an invite, so the early-access gate
 * refused the account and put them on the waitlist. The page tells them so,
 * with a contact link and a link back to sign in.
 */
export const OnTheWaitlist = meta.story({
  render: () => <EarlyAccessWaitlistPage />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText("You're on the waitlist")).toBeVisible()
    await expect(
      canvas.getByRole("link", { name: "Contact us" }),
    ).toHaveAttribute("href", expect.stringMatching(/^mailto:/))
  },
})
