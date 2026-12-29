import { expect, it } from "vitest"

import {
  bitbucketSourceScope,
  bitbucketSourceScopeSchema,
} from "./bitbucket.js"

it("accepts workspace and repository names, and counts them", () => {
  const scope = { repositories: ["Acme/web", "acme/api.v2", "acme_co/x-1"] }
  expect(bitbucketSourceScopeSchema.parse(scope)).toEqual(scope)
  expect(bitbucketSourceScope.summarize(scope)).toBe(
    "pull requests of 3 Bitbucket repositories",
  )
})

// Each name becomes a path of the mirror and of an API request.
it.each([
  "web",
  "acme/platform/web",
  "acme/..",
  "acme/.",
  "../web",
  "acme/web.git",
  "acme/web?x=1",
  "acme/web#1",
  "acme/%2e%2e",
  "https://bitbucket.org/acme/web",
])("refuses the name %s", (name) => {
  expect(
    bitbucketSourceScopeSchema.safeParse({ repositories: [name] }).success,
  ).toBe(false)
})

it("refuses an empty list, a second case of one name, and an unknown key", () => {
  for (const scope of [
    { repositories: [] },
    { repositories: ["acme/web", "Acme/Web"] },
    { repositories: ["acme/web"], projects: ["WEB"] },
  ])
    expect(bitbucketSourceScopeSchema.safeParse(scope).success).toBe(false)
})
