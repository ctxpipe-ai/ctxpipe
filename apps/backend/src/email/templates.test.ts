import { render } from "@react-email/render"
import { expect, it } from "vitest"

import { AccountExistsEmail } from "./templates/account-exists.js"
import { InvitationEmail } from "./templates/invitation.js"
import { ResetPasswordEmail } from "./templates/reset-password.js"
import { VerifyEmail } from "./templates/verify-email.js"

// The templates import React types only, so the backend must compile JSX
// with the automatic runtime. Each template must render its link.
it.each([
  [
    "invitation",
    InvitationEmail({
      inviteLink: "https://app.example.com/invite",
      inviterName: "Ada",
      inviterEmail: "ada@example.com",
      organizationName: "Example Org",
    }),
    "https://app.example.com/invite",
  ],
  [
    "reset password",
    ResetPasswordEmail({
      url: "https://app.example.com/reset",
      userEmail: "ada@example.com",
    }),
    "https://app.example.com/reset",
  ],
  [
    "verify email",
    VerifyEmail({
      url: "https://app.example.com/verify",
      userEmail: "ada@example.com",
    }),
    "https://app.example.com/verify",
  ],
  [
    "account-exists",
    AccountExistsEmail({
      signInUrl: "https://app.example.com/sign-in",
      resetUrl: "https://app.example.com/forgot",
      userEmail: "ada@example.com",
    }),
    "https://app.example.com/sign-in",
  ],
])("renders the %s email with its link", async (_, template, link) => {
  expect(await render(template)).toContain(link)
})

// The logo is "ctx" in the dark body text color with only the "|" in teal,
// as in the app logo.
it.each([
  [
    "verify email",
    VerifyEmail({
      url: "https://app.example.com/verify",
      userEmail: "ada@example.com",
    }),
  ],
  [
    "account-exists",
    AccountExistsEmail({
      signInUrl: "https://app.example.com/sign-in",
      resetUrl: "https://app.example.com/forgot",
      userEmail: "ada@example.com",
    }),
  ],
])("renders the %s logo as dark ctx and a teal bar", async (_, template) => {
  const html = await render(template)
  expect(html).toMatch(
    /<p style="[^"]*color:#1a1a1a[^"]*">ctx<span style="color:#40e0d0">\|<\/span><\/p>/,
  )
})
