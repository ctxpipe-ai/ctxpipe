import { describe, expect, it } from "vitest"

import {
  jiraSiteFromFitPayload,
  parseAtlassianApiBaseUrlFromFitPayload,
  resolveAtlassianConfluenceApiBaseUrl,
  validateAtlassianProductApiBaseUrl,
} from "./atlassian-api-base-url.js"

describe("validateAtlassianProductApiBaseUrl", () => {
  it("accepts https api.atlassian.com with path", () => {
    expect(
      validateAtlassianProductApiBaseUrl(
        "https://api.atlassian.com/ex/confluence/4c822e2f-510f-48b9-b8d0-8419d0932949",
      ),
    ).toBe(
      "https://api.atlassian.com/ex/confluence/4c822e2f-510f-48b9-b8d0-8419d0932949",
    )
  })

  it("strips trailing slashes", () => {
    expect(
      validateAtlassianProductApiBaseUrl(
        "https://api.atlassian.com/ex/confluence/uuid/",
      ),
    ).toBe("https://api.atlassian.com/ex/confluence/uuid")
  })

  it("rejects http", () => {
    expect(
      validateAtlassianProductApiBaseUrl(
        "http://api.atlassian.com/ex/confluence/x",
      ),
    ).toBeUndefined()
  })

  it("rejects wrong host", () => {
    expect(
      validateAtlassianProductApiBaseUrl("https://evil.com/ex/confluence/x"),
    ).toBeUndefined()
  })

  it("rejects origin-only URL", () => {
    expect(
      validateAtlassianProductApiBaseUrl("https://api.atlassian.com/"),
    ).toBeUndefined()
  })
})

describe("parseAtlassianApiBaseUrlFromFitPayload", () => {
  it("reads app.apiBaseUrl", () => {
    expect(
      parseAtlassianApiBaseUrlFromFitPayload({
        app: {
          apiBaseUrl: "https://api.atlassian.com/ex/confluence/abc",
        },
      }),
    ).toBe("https://api.atlassian.com/ex/confluence/abc")
  })

  it("returns undefined when app missing", () => {
    expect(parseAtlassianApiBaseUrlFromFitPayload({ sub: "x" })).toBeUndefined()
  })
})

describe("resolveAtlassianConfluenceApiBaseUrl", () => {
  it("prefers stored FIT base URL", () => {
    expect(
      resolveAtlassianConfluenceApiBaseUrl({
        cloudId: "c1",
        atlassianApiBaseUrl: "https://api.atlassian.com/ex/confluence/from-fit",
      }),
    ).toBe("https://api.atlassian.com/ex/confluence/from-fit")
  })

  it("falls back to cloudId template when null", () => {
    expect(
      resolveAtlassianConfluenceApiBaseUrl({
        cloudId: "c1",
        atlassianApiBaseUrl: null,
      }),
    ).toBe("https://api.atlassian.com/ex/confluence/c1")
  })
})

describe("jiraSiteFromFitPayload", () => {
  const legacy = "https://api.atlassian.com/ex/jira/cloud-1"
  const tenant = "https://acme.atlassian.net/gateway/api/ex/jira/cloud-1"
  const site = (app: Record<string, unknown>) => jiraSiteFromFitPayload({ app })

  it("reads the site from both forms, and the tenant form comes first", () => {
    expect(site({ apiBaseUrl: legacy })).toEqual({
      apiBaseUrl: legacy,
      cloudId: "cloud-1",
    })
    expect(site({ apiBaseUrl: legacy, tenantApiBaseUrl: tenant })).toEqual({
      apiBaseUrl: tenant,
      cloudId: "cloud-1",
    })
    // From June 15, 2027 `apiBaseUrl` has the tenant form.
    expect(site({ apiBaseUrl: `${tenant}/` })?.apiBaseUrl).toBe(tenant)
  })

  it.each([
    ["Confluence", "https://api.atlassian.com/ex/confluence/cloud-1"],
    ["http", "http://api.atlassian.com/ex/jira/cloud-1"],
    ["another host", "https://evil.example.com/ex/jira/cloud-1"],
    [
      "a host that only ends like a site",
      "https://acme.atlassian.net.evil.example.com/gateway/api/ex/jira/cloud-1",
    ],
    ["a user in the URL", "https://a:b@api.atlassian.com/ex/jira/cloud-1"],
    ["another port", "https://api.atlassian.com:8443/ex/jira/cloud-1"],
    ["a longer path", "https://api.atlassian.com/ex/jira/cloud-1/rest"],
    ["no URL", "cloud-1"],
  ])("refuses %s", (_name, apiBaseUrl) => {
    expect(site({ apiBaseUrl })).toBeUndefined()
  })
})
