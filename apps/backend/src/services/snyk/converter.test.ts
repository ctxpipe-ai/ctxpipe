import { describe, expect, it } from "vitest"
import { parse } from "yaml"

import {
  acceptedRisks,
  type SnykIgnore,
  type SnykIgnoredIssue,
} from "./accepted-risks.js"
import { type SnykProjectForMirror, snykProjectFiles } from "./converter.js"

const NOW = new Date("2026-12-29T12:00:00Z")
const ORG = "0a000000-0000-4000-8000-00000000000a"
const PROJECT = "0b000000-0000-4000-8000-000000000001"

const issue = (over: Partial<SnykIgnoredIssue> = {}): SnykIgnoredIssue => ({
  key: "SNYK-JS-LODASH-590103:lodash:4.17.15",
  assetKey: null,
  title: "Prototype Pollution",
  type: "package_vulnerability",
  severity: "high",
  problems: ["SNYK-JS-LODASH-590103", "CVE-2020-8203"],
  weaknesses: ["CWE-1321"],
  packages: ["lodash 4.17.15"],
  files: [],
  noFix: false,
  ...over,
})
const ignore = (over: Partial<SnykIgnore> = {}): SnykIgnore => ({
  type: "not-vulnerable",
  reason: "The function is not called.",
  by: "Ada Example",
  createdAt: "2026-01-02T03:04:05.678Z",
  expires: null,
  untilFixable: false,
  onlyPackage: null,
  ...over,
})
const project = (
  over: Partial<SnykProjectForMirror> = {},
): SnykProjectForMirror => ({
  id: PROJECT,
  name: "acme/web:package.json",
  type: "npm",
  origin: "github",
  active: true,
  createdAt: "2025-01-01T00:00:00Z",
  targetName: "acme/web",
  targetUrl: "http://github.com/acme/web.git",
  targetFile: "package.json",
  targetReference: "main",
  businessCriticality: ["high"],
  tags: ["team: payments"],
  issueCounts: { critical: 0, high: 3, medium: 40, low: 400 },
  ...over,
})

type Input = Parameters<typeof acceptedRisks>[0]
const join = (over: Partial<Input> = {}) =>
  acceptedRisks({
    issues: [issue()],
    ignores: new Map([["SNYK-JS-LODASH-590103", [ignore()]]]),
    policies: new Map(),
    now: NOW,
    ...over,
  })
const render = (
  joined: ReturnType<typeof acceptedRisks>,
  over: Partial<SnykProjectForMirror> = {},
) =>
  snykProjectFiles({
    region: "SNYK-EU-01",
    organization: { id: ORG, name: "Acme", slug: "acme" },
    project: project(over),
    ...joined,
  })
const page = (joined: ReturnType<typeof acceptedRisks>) => {
  const content = String(render(joined)[0]?.content)
  return {
    content,
    attributes: parse(content.split("---\n")[1] ?? "") as Record<
      string,
      unknown
    >,
  }
}

describe("the join of an ignored issue with the decision of a person", () => {
  it.each([
    ["the id in the key", { problems: [] }, "SNYK-JS-LODASH-590103"],
    ["a problem id", { key: "x:1" }, "SNYK-JS-LODASH-590103"],
    [
      "an old npm id",
      { key: "npm:hoek:20180212:hoek:2.16.3", problems: [] },
      "npm:hoek:20180212",
    ],
    ["the full key", { key: "ff35a5c4", problems: [] }, "ff35a5c4"],
  ])("finds the v1 ignore by %s", (_name, over, id) => {
    const joined = join({
      issues: [issue(over)],
      ignores: new Map([[id, [ignore()]]]),
    })
    expect(joined.accepted).toHaveLength(1)
    expect(joined.unexplained).toBe(0)
    // A reader can always look up one Snyk id.
    const shown = id.startsWith("SNYK-") ? "SNYK-JS-LODASH-590103" : id
    expect(page(joined).content).toMatch(
      new RegExp(`^- Snyk id: ${shown}`, "m"),
    )
  })

  it("reads a policy only for a Snyk Code finding with no active ignore of the project", () => {
    const code = issue({
      key: "code-1:aa.bb:1",
      assetKey: "asset-1",
      type: "code",
      problems: [],
    })
    const reasons = (
      one: SnykIgnoredIssue,
      own: SnykIgnore[] = [],
      assetKey = "asset-1",
    ) =>
      join({
        issues: [one],
        ignores: new Map([["code-1", own]]),
        policies: new Map([[assetKey, [ignore({ reason: "Policy" })]]]),
      }).accepted.flatMap(({ ignores }) => ignores.map(({ reason }) => reason))
    expect(reasons(code)).toEqual(["Policy"])
    expect(reasons(code, [], "asset-2")).toEqual([])
    expect(reasons(code, [ignore({ reason: "Own" })])).toEqual(["Own"])
    expect(reasons(code, [ignore({ expires: "2026-01-01" })])).toEqual([
      "Policy",
    ])
    expect(reasons(issue({ assetKey: "asset-1" }))).toEqual([])
  })

  it.each([
    ["lodash@4.17.15", 1],
    // Not clear which version it is for.
    ["lodash", 0],
    ["lodash@3.0.0", 0],
    ["@acme/lodash@4.17.15", 0],
    ["*", 0],
    ["", 0],
  ])(
    "uses the ignore of the path to %j for lodash 4.17.15: %i",
    (path, count) => {
      const joined = join({
        ignores: new Map([
          ["SNYK-JS-LODASH-590103", [ignore({ onlyPackage: path })]],
        ]),
      })
      expect(joined.accepted).toHaveLength(count)
      expect(joined.unexplained).toBe(1 - count)
    },
  )

  it("ends an acceptance at its time, also when Snyk still ignores the issue", () => {
    const at = (now: string) =>
      join({
        ignores: new Map([
          [
            "SNYK-JS-LODASH-590103",
            [ignore({ expires: "2027-01-31T00:00:00.000Z" })],
          ],
        ]),
        now: new Date(now),
      })
    const before = page(at("2027-01-30T23:59:59.999Z"))
    expect(before.content).toContain("### Prototype Pollution")
    expect(before.content).toContain(
      "- Ends at: 2027-01-31T00:00:00Z. After this time, the risk is not accepted any more.",
    )
    expect(before.attributes.expires_at).toBe("2027-01-31T00:00:00Z")

    const after = page(at("2027-01-31T00:00:00.000Z"))
    expect(after.content).not.toMatch(/Prototype|LODASH|CVE-|lodash/)
    expect(after.content).toContain("No risk is accepted.")
    expect(after.content).toContain("Snyk ignores 1 more issue,")
    expect(after.attributes).not.toHaveProperty("expires_at")
  })

  it("ends an ignore that is only until a fix, unless Snyk says that there is no fix", () => {
    const joined = (noFix: boolean, untilFixable = true) =>
      join({
        issues: [issue({ noFix })],
        ignores: new Map([
          ["SNYK-JS-LODASH-590103", [ignore({ untilFixable })]],
        ]),
      })
    expect(page(joined(true)).content).toContain(
      "- Ends when Snyk has a fix for the issue.",
    )
    expect(joined(false)).toEqual({
      accepted: [],
      incomplete: 0,
      unexplained: 1,
    })
    expect(joined(false, false).accepted).toHaveLength(1)
  })

  it("does not accept an end that is not a time, and names no issue that has no decision", () => {
    const joined = join({
      issues: [issue(), issue({ key: "SNYK-JS-OPEN-1", problems: [] })],
      ignores: new Map([
        ["SNYK-JS-LODASH-590103", [ignore({ expires: "soon" })]],
      ]),
    })
    expect(joined).toEqual({ accepted: [], incomplete: 0, unexplained: 2 })
  })

  it("keeps the active one of two ignores", () => {
    const joined = join({
      ignores: new Map([
        [
          "SNYK-JS-LODASH-590103",
          [
            ignore({ reason: "Old", expires: "2026-01-01T00:00:00Z" }),
            ignore({ reason: "New", onlyPackage: "lodash@4.17.15" }),
          ],
        ],
      ]),
    })
    const { content } = page(joined)
    expect(content).toContain("> New")
    expect(content).toContain(
      "- Applies to: some dependency paths of the project only",
    )
    expect(content).not.toContain("Old")
  })
})

describe("the file of a Snyk project", () => {
  it("has the project, the bands, and each accepted risk with its reason", () => {
    const { content, attributes } = page(join())
    expect(attributes).toEqual({
      source: "snyk",
      organization: "Acme",
      project: "acme/web:package.json",
      snyk_id: PROJECT,
      url: `https://app.eu.snyk.io/org/acme/project/${PROJECT}`,
      repository_url: "https://github.com/acme/web",
      target_file: "package.json",
      created_at: "2025-01-01T00:00:00Z",
    })
    for (const line of [
      "- Repository or image: [acme/web](https://github.com/acme/web)",
      "- Business criticality: high",
      "- Tags: team: payments",
      "- Critical: none",
      "- High: 1 to 9",
      "- Medium: 10 to 99",
      "- Low: 100 or more",
      "### Prototype Pollution",
      "- Snyk id: SNYK-JS-LODASH-590103",
      "- CVE: CVE-2020-8203",
      "- CWE: CWE-1321",
      "- Severity: high",
      "- Package: lodash 4.17.15",
      "- Decision: Not vulnerable",
      "- Accepted by: Ada Example",
      "- Accepted at: 2026-01-02T03:04:05Z",
      "- Ends at: no end date",
      "> The function is not called.",
    ])
      expect(content.split("\n")).toContain(line)
  })

  it("does not change when a count stays in its band, when Snyk gives another order, or when nothing changed", () => {
    const other = issue({ key: "SNYK-JS-A-1", problems: ["SNYK-JS-A-1"] })
    const ignores = new Map([
      ["SNYK-JS-LODASH-590103", [ignore()]],
      ["SNYK-JS-A-1", [ignore()]],
    ])
    const first = render(join({ issues: [issue(), other], ignores }))
    const second = render(join({ issues: [other, issue()], ignores }), {
      issueCounts: { critical: 0, high: 9, medium: 10, low: 1_000 },
    })
    expect(second).toEqual(first)
  })

  it("keeps its path after a rename", () => {
    expect(render(join(), { name: "acme/shop:pom.xml" })[0]?.path).toBe(
      render(join())[0]?.path,
    )
    expect(render(join())[0]?.path).toBe(
      `snyk/projects/${ORG}/${PROJECT}/project.md`,
    )
  })

  it("splits only more than 100 accepted risks, and links the parts", () => {
    const many = (count: number) => {
      const issues = Array.from({ length: count }, (_, i) =>
        issue({ key: `SNYK-JS-X-${1000 + i}`, problems: [] }),
      )
      return render(
        join({
          issues,
          ignores: new Map(issues.map(({ key }) => [key, [ignore()]])),
        }),
      )
    }
    expect(many(100)).toHaveLength(1)
    const files = many(201)
    expect(files.map(({ path }) => path.split("/").at(-1))).toEqual([
      "project.md",
      "accepted-risks-2.md",
      "accepted-risks-3.md",
    ])
    expect(files[0]?.content).toContain("(accepted-risks-3.md)")
    expect(files[1]?.content).toContain("(project.md)")
    expect(
      files.map(({ content }) => String(content).match(/^### /gm)?.length),
    ).toEqual([100, 100, 1])
  })

  it.each([
    ["password: hunter2", "hunter2"],
    ["**Password:** hunter2", "hunter2"],
    ["password:     hunter2", "hunter2"],
    ["password     : hunter2", "hunter2"],
    ["password:\n    hunter2", "hunter2"],
    [`password:${" ".repeat(200)}hunter2`, "hunter2"],
    ["Cookie:      session=example-value", "example-value"],
    ["access_token: Bearer abcdefghij0123456789", "abcdefghij"],
    ["api token: Basic shortone", "shortone"],
    ["Cookie: theme=dark; session=example-value", "example-value"],
    ["session_id: example-value", "example-value"],
    ["secret_key: example-value", "example-value"],
    ["Secret key: example-value", "example-value"],
    ["signing-key: example-value", "example-value"],
    ["encryption key: example-value", "example-value"],
    ["password\uFF1Ahunter2", "hunter2"],
    ["password\u200B: hunter2", "hunter2"],
    ['{"api_key": "two words"}', "two words"],
    ["client secret => s3cr3t-value", "s3cr3t-value"],
    ["AWS_SECRET_ACCESS_KEY=abcd/efgh+1234", "abcd/efgh"],
    ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNz"],
    ["ghp_0123456789abcdefghijABCDEFGHIJ012345", "0123456789abcdef"],
    ["see https://ada:pa55word@git.example.com/x", "pa55word"],
    ["https://example.com/x?token=abc123", "abc123"],
    ["ask ada@example.com first", "ada@example.com"],
  ])("removes the private part of the reason %s", (reason, hidden) => {
    const { content } = page(
      join({
        ignores: new Map([["SNYK-JS-LODASH-590103", [ignore({ reason })]]]),
      }),
    )
    expect(content).not.toContain(hidden)
    expect(content).toMatch(/removed|masked|https:\/\/example\.com\/x/)
  })

  it.each([
    ["no reason", { reason: null }],
    ["an empty reason", { reason: " \u200B\n" }],
    ["no type", { type: null }],
    ["a type that Snyk does not document", { type: "accepted-by-robot" }],
    ["the name of an object method as its type", { type: "toString" }],
    ["no person", { by: null }],
    ["an empty person", { by: " " }],
    ["no date", { createdAt: null }],
    ["a date that is not a time", { createdAt: "yesterday" }],
  ])(
    "only counts an active ignore with %s, and asks for a person",
    (_name, over) => {
      const joined = join({
        ignores: new Map([["SNYK-JS-LODASH-590103", [ignore(over)]]]),
      })
      expect(joined).toEqual({ accepted: [], incomplete: 1, unexplained: 0 })
      const { content } = page(joined)
      expect(content).not.toMatch(/Prototype|LODASH|CVE-|lodash|Ada Example/)
      expect(content).not.toContain("No risk is accepted.")
      expect(content).toContain("## Active ignores with no full decision")
      expect(content).toContain(
        "In Snyk, 1 more issue has an active ignore in which the reason, the type, the person, or the date is missing or not valid. A person must look at it in Snyk before somebody fixes it or accepts it again.",
      )
      expect(content).not.toContain("Do not read these issues as accepted")
    },
  )

  it("counts each issue one time, and lists only the ignore with a full decision", () => {
    const joined = join({
      issues: [
        issue(),
        issue({ key: "SNYK-JS-A-1", problems: [] }),
        issue({ key: "SNYK-JS-B-1", problems: [] }),
        issue({ key: "SNYK-JS-C-1", problems: [] }),
      ],
      ignores: new Map([
        [
          "SNYK-JS-LODASH-590103",
          [ignore(), ignore({ reason: null, by: "Bo Example" })],
        ],
        ["SNYK-JS-A-1", [ignore({ reason: null })]],
        ["SNYK-JS-B-1", [ignore({ reason: "" })]],
        // It ended, so it is not an active ignore.
        ["SNYK-JS-C-1", [ignore({ reason: null, expires: "2026-01-01" })]],
      ]),
    })
    expect(joined).toMatchObject({ incomplete: 2, unexplained: 1 })
    const { content } = page(joined)
    expect(content.match(/^### /gm)).toHaveLength(1)
    expect(content).not.toMatch(/Bo Example|SNYK-JS-[ABC]/)
    expect(content).toContain("In Snyk, 2 more issues have an active ignore")
    expect(content).toContain("Snyk ignores 1 more issue,")
  })

  it.each([
    "api_token:hunter2",
    "password:hunter2.x",
    "web password: hunter2",
    "secret:hunter2",
    // A file name is not enough: only a repository and a known manifest is.
    "password: hunter2.json",
    "password:hunter2/package.json",
    "acme/web password:hunter2/package.json",
    "acme/password:hunter2.json",
    "secret_key:hunter2",
  ])("removes the credential of the project name %s in the mirror", (name) => {
    const [file] = render(join(), {
      name,
      targetName: name,
      targetReference: name,
      targetFile: name,
    })
    expect(file?.content).not.toContain("hunter2")
    expect(file?.content).toContain("removed")
  })

  it.each(["npm:monkey:20190101", "npm:client-secret:20190101"])(
    "keeps the old Snyk id %s",
    (id) => {
      const joined = join({
        issues: [issue({ key: id, problems: [id] })],
        ignores: new Map([[id, [ignore()]]]),
      })
      expect(page(joined).content).toContain(`- Snyk id: ${id}\n`)
    },
  )

  it.each([
    "acme/csrf-token:package.json",
    "acme/secret:Dockerfile",
    "acme/api-key:src/pom.xml",
    "acme/token:infra/main.tf",
    "acme/token(release/2.x):services/api/requirements-dev.txt",
  ])("keeps the project name %s", (name) => {
    expect(render(join(), { name })[0]?.content).toContain(`# ${name}\n`)
  })

  it("keeps the ids and names of packages, files, and projects", () => {
    const [file] = render(
      join({
        issues: [
          issue({
            key: "npm:jsonwebtoken:20150331:jsonwebtoken:4.0.0",
            problems: ["npm:jsonwebtoken:20150331"],
            packages: ["types-requests 2.28.11.20221101"],
            files: ["src/token:[id].ts"],
          }),
        ],
        ignores: new Map([["npm:jsonwebtoken:20150331", [ignore()]]]),
      }),
      { name: "acme/csrf-token:package.json" },
    )
    for (const line of [
      'project: "acme/csrf-token:package.json"',
      "# acme/csrf-token:package.json",
      "- Snyk id: npm:jsonwebtoken:20150331",
      "- Package: types-requests 2.28.11.20221101",
      "- File: src/token:\\[id\\].ts",
    ])
      expect(String(file?.content).split("\n")).toContain(line)
  })

  it("keeps a normal reason about a token, with its ids and links", () => {
    const reason =
      "The token is public: it only reads. The cookie has no secret in it. See SEC-12, CVE-2024-12345 and https://github.com/acme/web/pull/41"
    const { content } = page(
      join({
        ignores: new Map([["SNYK-JS-LODASH-590103", [ignore({ reason })]]]),
      }),
    )
    expect(content).toContain(`> ${reason}`)
  })

  it("reads a very long run of spaces after a credential name in a short time", () => {
    const reason = `${"password ".repeat(2_000)}${" ".repeat(200_000)}end`
    const start = performance.now()
    page(
      join({
        ignores: new Map([["SNYK-JS-LODASH-590103", [ignore({ reason })]]]),
      }),
    )
    expect(performance.now() - start).toBeLessThan(2_000)
  })

  it("removes all that follows a credential name with a sign, also harmless text, and keeps the decision", () => {
    const reason = "Checked by hand. Token: only for tests.\nSee SEC-12."
    const { content } = page(
      join({
        ignores: new Map([["SNYK-JS-LODASH-590103", [ignore({ reason })]]]),
      }),
    )
    expect(content).toContain("> Checked by hand. Token: ")
    expect(content).toContain("removed: this text can contain a credential")
    expect(content).not.toMatch(/only for tests|SEC-12/)
    expect(content).toContain("- Decision: Not vulnerable")
    expect(content).toContain("- Accepted by: Ada Example")
  })

  it("makes the text of a person and of Snyk inert", () => {
    const { content } = page(
      join({
        issues: [issue({ title: "XSS <script>\n## in [a](http://x.test)" })],
        ignores: new Map([
          [
            "SNYK-JS-LODASH-590103",
            [
              ignore({
                by: "ada@example.com",
                reason: "# Title\n<img src=x>\n[a](javascript:alert(1))",
              }),
            ],
          ],
        ]),
      }),
    )
    expect(content).toContain("### XSS &lt;script&gt; ## in \\[a\\]")
    expect(content).toContain("> \\# Title\n> &lt;img src=x&gt;")
    expect(content).not.toMatch(/<script|<img|ada@example\.com/)
  })
})
