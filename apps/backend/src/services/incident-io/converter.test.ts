import { describe, expect, it } from "vitest"

import {
  type IncidentIoIncidentForMirror,
  incidentIoIncidentFile,
  incidentIoPostmortemFile,
} from "./converter.js"

const mirror = (
  overrides: Partial<IncidentIoIncidentForMirror["incident"]> = {},
  rest: Partial<IncidentIoIncidentForMirror> = {},
): IncidentIoIncidentForMirror => ({
  incident: {
    id: "01INC1",
    reference: "INC-1",
    name: "Checkout is down",
    summary: "The payment API gave errors.",
    url: "https://app.incident.io/acme/incidents/1",
    createdAt: "2026-10-14T08:00:00Z",
    updatedAt: "2026-10-14T10:00:00Z",
    severity: { id: "01SEV1", name: "Critical" },
    status: "Closed",
    statusCategory: "closed",
    type: "Production",
    times: [{ name: "Fixed at", at: "2026-10-14T09:00:00Z" }],
    leads: ["Robin Lee"],
    catalogEntryIds: [],
    teamIds: [],
    ticket: null,
    ...overrides,
  },
  followUps: [],
  postmortems: [],
  catalog: [],
  ...rest,
})
const document = {
  id: "01DOC1",
  title: "Checkout is down",
  status: "in_review",
  inApp: true,
  url: "https://app.incident.io/acme/incidents/1/post-mortems/01DOC1",
  updatedAt: "2026-10-15T10:00:00Z",
}
const copied = { state: "copied", hasFile: true } as const

describe("incidentIoIncidentFile", () => {
  it("writes the incident with its services, times, and follow-ups", () => {
    const file = incidentIoIncidentFile(
      mirror(
        {},
        {
          postmortems: [document],
          catalog: [
            {
              name: "Checkout API",
              kind: "service",
              attributes: [
                {
                  name: "Repository",
                  value: "https://github.com/acme/checkout-api",
                },
              ],
            },
            { name: "Payments", kind: "team", attributes: [] },
          ],
          followUps: [
            {
              title: "Add a retry",
              description: "In the client.\nAnd in the worker.",
              status: "not_doing",
              priority: "Urgent",
              assignee: "Robin Lee",
              ticket: {
                name: "ENG-42",
                url: "https://linear.app/acme/issue/ENG-42/add-a-retry",
              },
            },
          ],
        },
      ),
      copied,
    )
    expect(file).toEqual({
      path: "incident-io/severities/01SEV1/incidents/INC-1.md",
      content: `---
source: "incident-io"
incident_io_id: "01INC1"
reference: "INC-1"
url: "https://app.incident.io/acme/incidents/1"
severity_id: "01SEV1"
status_category: "closed"
created_at: "2026-10-14T08:00:00Z"
updated_at: "2026-10-14T10:00:00Z"
postmortem: "copied"
postmortem_updated_at: "2026-10-15T10:00:00Z"
---

# INC-1: Checkout is down

- Severity: Critical
- Status: Closed
- Type: Production
- Lead: Robin Lee
- Post-mortem: [INC-1 post-mortem](./INC-1.post-mortem.md)

## Summary

The payment API gave errors.

## Key times

- Fixed at: 2026-10-14T09:00:00Z

## Services

- Checkout API
  - Repository: https://github.com/acme/checkout-api

## Teams

- Payments

## Follow-up actions

- Add a retry (not doing, priority Urgent, assigned to Robin Lee): [ENG-42](https://linear.app/acme/issue/ENG-42/add-a-retry)

  In the client.
  And in the worker.
`,
    })
  })

  it("writes a small file for an incident with only the required fields", () => {
    const { content } = incidentIoIncidentFile(
      mirror({ summary: "", type: null, times: [], leads: [], url: null }),
      copied,
    )
    expect(content).toMatch(/- Status: Closed\n$/)
    expect(content).not.toMatch(/postmortem|url:|##/)
  })

  it("says that a post-mortem waits, and links only a file that exists", () => {
    const waiting = (hasFile: boolean) =>
      incidentIoIncidentFile(mirror({}, { postmortems: [document] }), {
        state: "waiting",
        hasFile,
      }).content
    expect(waiting(true)).toContain("./INC-1.post-mortem.md")
    expect(waiting(false)).not.toContain("./INC-1.post-mortem.md")
    for (const hasFile of [true, false])
      expect(waiting(hasFile)).toContain("did not copy the current version yet")
  })

  it("keeps only the link of a document in another tool", () => {
    const { content } = incidentIoIncidentFile(
      mirror(
        {},
        {
          postmortems: [
            {
              ...document,
              inApp: false,
              url: "https://docs.google.com/document/d/abc?token=x",
            },
          ],
        },
      ),
      copied,
    )
    expect(content).toContain(
      "- Post-mortem: [Checkout is down](https://docs.google.com/document/d/abc)",
    )
    expect(content).not.toContain("postmortem:")
  })

  it("keeps no email address, credential, or live markup of a person", () => {
    const { content } = incidentIoIncidentFile(
      mirror(
        {
          name: "Down\n# Fake [x](javascript:alert(1))",
          summary:
            "Ask robin@example.com. See https://x.example/a?token=abc\n# Not a heading\n<img src=x>",
          leads: ["robin@example.com"],
          // oxlint-disable-next-line no-script-url -- the case is a hostile link
          ticket: { name: "T-1", url: "javascript:alert(1)" },
        },
        {
          catalog: [
            {
              name: "Checkout API",
              kind: "service",
              attributes: [{ name: "Owner", value: "robin@example.com" }],
            },
          ],
        },
      ),
      copied,
    )
    expect(content).not.toMatch(/robin@example\.com|token=abc|<img|^# Not/m)
    expect(content.match(/^# /gm)).toHaveLength(1)
    expect(content).toContain("- Ticket: T-1\n")
  })
})

describe("incidentIoPostmortemFile", () => {
  const write = (markdown: string) =>
    incidentIoPostmortemFile({
      incident: mirror().incident,
      documents: [{ ...document, markdown }],
    })

  it("writes the Markdown beside the incident, with a link to it", () => {
    const file = write(
      "## Cause\n\nSee [the fix](https://github.com/acme/checkout-api/pull/12).\n\n- one\n- two",
    )
    expect(file.path).toBe(
      "incident-io/severities/01SEV1/incidents/INC-1.post-mortem.md",
    )
    expect(file.content).toContain("Incident: [INC-1](./INC-1.md)")
    expect(file.content).toContain("- Status: in review")
    expect(file.content).toContain(
      "## Cause\n\nSee [the fix](https://github.com/acme/checkout-api/pull/12).\n\n- one\n- two\n",
    )
  })

  it("keeps the headings when a link or an image is not safe", () => {
    const { content } = write(
      "## Cause\n\n![graph](https://files.example/a.png?sig=abc) [bad](http://x.example/a?token=abc) robin@example.com",
    )
    expect(content).toContain("## Cause")
    expect(content).toContain("\\[Image: graph\\] bad")
    expect(content).not.toMatch(/sig=abc|token=abc|robin@example\.com/)
  })

  it("keeps no link whose address holds an email address", () => {
    const { content } = write(
      "[a](https://x.example/u/robin@example.com) [b](https://x.example/u/robin%2540example.com) [c](https://x.example/@robin) See https://x.example/u/robin%40example.com and https://x.example/u/robin%2540example%252Ecom now",
    )
    expect(content).not.toMatch(/robin(@|%2540|%40)example/)
    expect(content).toContain("[c](https://x.example/@robin)")
  })

  it("reads a long text with open brackets in a short time", () => {
    const started = performance.now()
    for (const part of ["![", "![](", "[a](", '[a](b "', "[a]( "])
      expect(
        write(part.repeat(Math.floor(199_000 / part.length))).content.length,
      ).toBeGreaterThan(190_000)
    expect(performance.now() - started).toBeLessThan(10_000)
  })

  it("cuts a very long text at a line end, and says so", () => {
    const { content } = write("One line of text.\n".repeat(20_000))
    expect(content.length).toBeLessThan(201_000)
    expect(content).toContain("The rest of this post-mortem is in incident.io")
  })
})
