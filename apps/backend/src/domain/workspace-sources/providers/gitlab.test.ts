import { describe, expect, it } from "vitest"

import { gitlabSourceScopeSchema } from "./gitlab.js"

const accepts = (...projects: string[]) =>
  gitlabSourceScopeSchema.safeParse({ projects }).success

describe("gitlabSourceScopeSchema", () => {
  it("accepts the full path of a project, also in subgroups", () => {
    expect(accepts("acme/web", "acme/platform/tools/cli_v2.0")).toBe(true)
  })

  it.each([
    "web",
    "/acme/web",
    "acme//web",
    "acme/../web",
    "acme/.web",
    "acme/web/",
    "https://gitlab.com/acme/web",
    "acme/web?ref=main",
    "acme/we b",
  ])("refuses %s, which is not a safe project path", (path) => {
    expect(accepts(path)).toBe(false)
  })

  it("refuses one project two times, also with another case", () => {
    expect(accepts("acme/web", "Acme/Web")).toBe(false)
  })
})
