import { describe, expect, it } from "vitest"

import { emailFromInviteLinkHash } from "./invite-link-email"

describe("emailFromInviteLinkHash", () => {
  it("reads the url-encoded address of the fragment", () => {
    expect(emailFromInviteLinkHash("#email=jane.doe%2Bctx%40example.com")).toBe(
      "jane.doe+ctx@example.com",
    )
  })

  it("reads an address that is not encoded", () => {
    expect(emailFromInviteLinkHash("#email=jane@example.com")).toBe(
      "jane@example.com",
    )
  })

  it("ignores other keys of the fragment", () => {
    expect(emailFromInviteLinkHash("#from=crm&email=jane%40example.com")).toBe(
      "jane@example.com",
    )
  })

  it.each([
    ["no fragment", ""],
    ["an empty fragment", "#"],
    ["a fragment without the email key", "#section=terms"],
    ["an empty value", "#email="],
  ])("returns null for %s", (_case, hash) => {
    expect(emailFromInviteLinkHash(hash)).toBeNull()
  })

  it.each([
    ["a broken percent escape", "#email=jane%E0%A4%A"],
    ["an invalid percent escape before the @", "#email=jane%ZZ%40example.com"],
    ["a value with no @", "#email=x"],
    ["a value with no domain", "#email=jane%40"],
    ["two addresses", "#email=a%40example.com%2Cb%40example.com"],
    ["markup", "#email=%3Cscript%3E%40example.com"],
  ])("returns null for %s", (_case, hash) => {
    expect(emailFromInviteLinkHash(hash)).toBeNull()
  })
})
