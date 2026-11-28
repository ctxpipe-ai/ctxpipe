import { describe, expect, it } from "vitest"

import { Pseudonyms } from "../../evals/knowledge/pseudonyms.js"

/*
 * The text scrub of an org twin (CTX-1661). A GitHub account can have a
 * login that is also a literal of code or a common word. The v1 import of
 * the Zulip twin replaced each `null` of 1,987 files with the pseudonym of
 * the account `null`.
 */

describe("the pseudonyms of an org twin", () => {
  it("keeps a login that is a literal or a common word in free text, and replaces only its mention", () => {
    const people = new Pseudonyms()
    const nobody = people.add("github:null", ["null"])
    const ghost = people.add("github:ghost", ["ghost"])
    const short = people.add("github:abc", ["abc"])
    const locale = people.add("github:bg", ["bg"])
    const will = people.add("zulip:4", ["Will Archer"])

    const text = [
      "The field is null, not undefined, and the ghost user has no avatar.",
      "Thanks @null and @Ghost, and @abc for the abc test of locale/bg.",
      "Ask @bg.",
      "Will Archer said it will land in May, and Will agreed.",
    ].join("\n")

    expect(people.scrub(text)).toBe(
      [
        "The field is null, not undefined, and the ghost user has no avatar.",
        `Thanks @${nobody} and @${ghost}, and @${short} for the abc test of locale/bg.`,
        `Ask @${locale}.`,
        `${will} said it will land in May, and Will agreed.`,
      ].join("\n"),
    )
    expect(people.named("null")).toBe(nobody)
  })

  it("still replaces a login and a first name that are no common word", () => {
    const people = new Pseudonyms()
    const person = people.add("github:quillwright", ["quillwright"])
    const bob = people.add("github:bob", ["bob"])
    const ada = people.add("zulip:11", ["Ada Quill"])

    expect(
      people.scrub(
        "quillwright and QuillWright reviewed it; bob merged; Ada approved.",
      ),
    ).toBe(
      `${person} and ${person} reviewed it; ${bob} merged; ${ada} approved.`,
    )
  })
})
