import { describe, expect, it } from "vitest"

import { withoutNamedCredentials } from "./named-credentials.js"

describe("withoutNamedCredentials", () => {
  it.each([
    "Authorization: Basic fixture",
    'Authorization: Digest username="jo", response="fixture"',
    "Cookie: sid=abc; other=fixture",
    '{"token":"fixture"}',
    '{"password":1234, "secretAccessKey":"fixture"}',
    '{"Authorization":["Basic abc","Basic fixture"],"a":1}',
    `{"Cookie":"theme=O'Reilly; sid=fixture"}`,
    JSON.stringify(JSON.stringify({ Cookie: 'theme="dark"; sid=fixture' })),
    "{ password: 'my fixture' }",
    // Ruby and PHP, Python, Java, and Node print a map in their own way.
    '{"password"=>"my fixture"}',
    "{'Authorization': b'Basic fixture'}",
    "{Authorization=Basic fixture, Cookie=sid=fixture}",
    "{ authorization: [ 'Basic fixture' ] }",
    "{'HTTP_AUTHORIZATION': 'Basic fixture', 'HTTP_COOKIE': 'sid=fixture'}",
    "[('Authorization', 'Basic fixture')]",
    'headers["Authorization"] = "Basic fixture"',
    "<password>fixture</password>",
    "Authorization -> Basic fixture",
    "Invalid token: fixture",
    "secret: abc,fixture;fixture&fixture#fixture",
    "GITHUB_TOKEN_PROD: fixture",
    "AWS_SECRET_ACCESS_KEY=fixture",
    "The API key: fixture",
    "Invalid authorization header: Basic fixture",
    "401 Invalid API key provided: fixture. Read the docs",
    "The token of this request: fixture",
    "DB_PASS=fixture",
    "{ pass: 'fixture' }",
    "Got Bearer abc1,fixture;fixture",
    "bearer fixturefixturefixture",
  ])("removes the credential: %s", (text) => {
    const out = withoutNamedCredentials(text)
    expect(out).toContain("[removed]")
    expect(out).not.toContain("fixture")
  })

  it.each([
    "The bearer token is missing",
    "Unexpected token, expected ;",
    "Unexpected token '}' at 1:2",
    "Test pass rate: 90%",
    "Cannot bypass: no route",
    "Token refresh failed after 3 tries, status: 500",
    "The authorization failed",
    "Invalid token:",
    '{"code":"ENOENT","key":"cart"}',
  ])("keeps text with no credential: %s", (text) => {
    expect(withoutNamedCredentials(text)).toBe(text)
  })

  it("removes the rest of the line, whatever it holds: the cost of the rule", () => {
    expect(withoutNamedCredentials("Unexpected token: punc (})")).toBe(
      "Unexpected token: [removed]",
    )
  })
})
