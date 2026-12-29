import { randomBytes } from "node:crypto"

import { HttpResponse, http } from "msw"
import { expect, it } from "vitest"

import { madeUpPrivateKey } from "../../../test/made-up-key.js"
import { useMswServer } from "../../../test/msw.js"
import { acceptedRisks } from "./accepted-risks.js"
import { listSnykProjects } from "./client.js"
import { scrubbed, snykProjectFiles } from "./converter.js"

const ORG = "0a000000-0000-4000-8000-00000000000a"
const server = useMswServer()

/** A credential: its name, the separator, the value, and the secret parts. */
type Form = [name: string, sign: string, value: string, secrets?: string[]]

// Made at run time, so that no scanner finds a secret in this file.
const token = `glpat-${randomBytes(10).toString("hex")}`
const key = madeUpPrivateKey(2048)
const FORMS: Record<string, Form> = {
  "a token that stands alone": ["", "", token],
  "a private key": ["", "", key, key.split("\n").slice(1, -1)],
  "a password": ["password", ":", "hunter2"],
  "a parameter": ["password", "=", "hunter2"],
  "a bearer header": ["Authorization", ":", "Bearer abc.def", ["abc.def"]],
  "a basic header": ["Authorization", ":", "Basic dXNlcjpw", ["dXNlcjpw"]],
  "a password of more words": ["Password", ":", "two words", ["two", "words"]],
  "more than one password": ["passwords", ":", "hunter2, hunter3", ["hunter"]],
  "a variable": ["DB_PASS", "=", "hunter2"],
  "a header with another scheme": [
    "Authorization",
    ":",
    "ApiKey k3y.value",
    ["k3y.value"],
  ],
  "a digest header": [
    "Authorization",
    ":",
    'Digest username="a", response="d1gest"',
    ["d1gest"],
  ],
  "a key header": ["X-Api-Key", ":", "k3yvalue"],
  "a cookie": ["Cookie", ":", "theme=dark; sid=s3ssion", ["s3ssion"]],
  "a cookie with a sign in its name": [
    "Cookie",
    ":",
    "a%2Fb = 1; sid=s3ssion",
    ["s3ssion"],
  ],
  "a new cookie": ["Set-Cookie", ":", "sid=s3ssion; Path=/", ["s3ssion"]],
}

const hide = (text: string) => `${text.slice(0, 3)}\u200B${text.slice(3)}`
const wide = (text: string) =>
  text.replace(/[!-~]/g, (sign) =>
    String.fromCharCode(sign.charCodeAt(0) + 0xfee0),
  )
const around =
  (before: string, after = before) =>
  (text: string) =>
    `${before}${text}${after}`
/** `mark` around the name, around the value, and around both. */
const marked = (open: string, close = open) => {
  const mark = around(open, close)
  return [
    ([name, sign, value]: Form) => `${mark(name)}${sign} ${value}`,
    ([name, sign, value]: Form) => `${mark(name + sign)} ${value}`,
    ([name, sign, value]: Form) => `${name}${sign} ${mark(value)}`,
    ([name, sign, value]: Form) => `${mark(name)}${sign} ${mark(value)}`,
    ([name, sign, value]: Form) => mark(`${name}${sign} ${value}`),
  ]
}
const spaced = (gap: string) => [
  ([name, sign, value]: Form) =>
    [name, sign, ...value.split(/(?<=^Bearer|^Basic) /)].join(gap),
]
const DISGUISES: Record<string, Array<(form: Form) => string>> = {
  none: spaced(" "),
  "zero-width characters": [
    ([name, sign, value]) => `${hide(name)}\u200B${sign}\u200B${hide(value)}`,
  ],
  "full-width signs": [
    ([name, sign, value]) => wide(`${name}${sign} ${value}`),
    ([name, sign, value]) =>
      `${name}${sign} ${value}`.replace(/[:=_;-]/g, wide),
  ],
  "a doubled sign": [([name, sign, value]) => `${name} ${sign}= ${value}`],
  "many spaces": spaced(" ".repeat(12)),
  tabs: spaced("\t\t"),
  "a new line and an indent": spaced("\n    "),
  bold: marked("**"),
  italic: marked("_"),
  strike: marked("~~"),
  code: marked("`"),
  "a code block": [
    ([name, sign, value]) => `\`\`\`\n${name}${sign} ${value}\n\`\`\``,
    ([name, sign, value]) => `${name}${sign}\n\`\`\`text\n${value}\n\`\`\``,
  ],
  "an escape": [([name, sign, value]) => `${name}\\${sign} ${value}`],
  "a list": [([name, sign, value]) => `- ${name}${sign}\n  - ${value}`],
  "a table": [([name, sign, value]) => `| ${name} ${sign} | ${value} |`],
  "a block quote": [
    ([name, sign, value]) => `${name}${sign}\n${value}`.replace(/^/gm, "> "),
  ],
  "double quotes": marked('"'),
  "single quotes": marked("'"),
  "curly quotes": marked("“", "”"),
  "upper case": [
    ([name, sign, value]) =>
      `${name.toUpperCase()}${sign} ${value.replace(/^Bearer|^Basic/, (scheme) => scheme.toUpperCase())}`,
  ],
}

it("shows no credential of a known form in a project file or in the picker, in each disguise", async () => {
  const cases = Object.entries(FORMS).flatMap(([form, parts]) =>
    Object.entries(DISGUISES).flatMap(([disguise, writers]) =>
      writers.map((write) => ({
        label: `${form}, ${disguise}: ${JSON.stringify(write(parts))}`,
        text: `Checked. ${write(parts)}`,
        secrets: parts[3] ?? [parts[2]],
      })),
    ),
  )
  server.use(
    http.get(`https://api.snyk.io/rest/orgs/${ORG}/projects`, () =>
      HttpResponse.json({
        data: cases.map(({ text }, index) => ({
          id: `p-${index}`,
          attributes: { name: text },
        })),
      }),
    ),
  )
  const picker = await listSnykProjects(
    { region: "SNYK-US-01", apiToken: "snyk-token-fixture" },
    ORG,
  )

  const leaks: string[] = []
  for (const [index, { label, text, secrets }] of cases.entries()) {
    const { accepted, ...counts } = acceptedRisks({
      issues: [
        {
          key: "SNYK-JS-A-1",
          assetKey: null,
          title: text,
          type: "package_vulnerability",
          severity: "high",
          problems: [],
          weaknesses: [],
          packages: [],
          files: [],
          noFix: false,
        },
      ],
      ignores: new Map([
        [
          "SNYK-JS-A-1",
          [
            {
              type: "wont-fix",
              reason: text,
              by: "Ada",
              createdAt: "2026-01-01T00:00:00Z",
              expires: null,
              untilFixable: false,
              onlyPackage: null,
            },
          ],
        ],
      ]),
      policies: new Map(),
      now: new Date(),
    })
    const clean = await scrubbed({
      accepted,
      project: {
        id: "p-1",
        name: text,
        type: null,
        origin: null,
        active: true,
        createdAt: null,
        targetName: text,
        targetUrl: null,
        targetFile: null,
        targetReference: text,
        businessCriticality: [],
        tags: [text],
        issueCounts: null,
      },
    })
    const [file] = snykProjectFiles({
      region: "SNYK-US-01",
      organization: { id: ORG, name: "Acme", slug: "acme" },
      ...clean,
      ...counts,
    })
    // Without the escapes of Markdown, which can split a value.
    const content = String(file?.content).replaceAll("\\", "")
    expect(content).toContain("Checked.")
    const name = picker.items[index]?.name ?? ""
    expect(name).toContain("Checked.")
    for (const [place, shown] of [
      ["file", content],
      ["picker", name],
    ] as const)
      if (secrets.some((secret) => shown.includes(secret)))
        leaks.push(`${place}: ${label}`)
  }
  expect(leaks).toEqual([])
})
