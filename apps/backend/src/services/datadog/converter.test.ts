import { describe, expect, it } from "vitest"
import { parse } from "yaml"

import {
  type DatadogMonitor,
  type DatadogService,
  type DatadogSlo,
  datadogNotebookFile,
  datadogServiceFiles,
  datadogServiceRoot,
  datadogTeamFiles,
  datadogTeamRoot,
} from "./converter.js"

const origin = { site: "datadoghq.eu", datadogOrgId: "org-1" } as const

const service = (overrides: Partial<DatadogService> = {}): DatadogService => ({
  id: "entity-1",
  name: "checkout",
  namespace: "default",
  displayName: "Checkout",
  description: "Takes the money.",
  owners: ["payments", "platform"],
  tags: ["env:prod"],
  tier: "1",
  lifecycle: "production",
  type: "web",
  languages: ["go"],
  dependsOn: ["service:ledger"],
  componentOf: [],
  links: [
    {
      name: "Runbook",
      type: "runbook",
      url: "https://wiki.example.com/x?id=3",
    },
    { name: "Source", type: "repo", url: "https://github.com/acme/shop" },
  ],
  contacts: [
    { name: "Support", type: "email", contact: "team@example.com" },
    {
      name: "Payments channel",
      type: "slack",
      contact: "https://acme.slack.com/archives/C1",
    },
  ],
  onCall: ["https://acme.pagerduty.com/service-directory/P1"],
  code: [
    {
      repository: "git@github.com:acme/shop.git",
      paths: ["services/checkout/**"],
    },
  ],
  ...overrides,
})

const monitor = (overrides: Partial<DatadogMonitor> = {}): DatadogMonitor => ({
  id: "7",
  name: "[Prod] Checkout errors",
  type: "query alert",
  query: "sum(last_5m):sum:checkout.errors{service:checkout} > 1000000000",
  message:
    "{{#is_alert}}\nSee the [runbook](https://wiki.example.com/pages?id=9).\n@slack-payments @pagerduty-Checkout @jo.smith@example.com\n{{/is_alert}}",
  escalationMessage: null,
  tags: ["team:payments", "service:checkout"],
  priority: 2,
  draft: false,
  thresholds: [
    { name: "warning", value: 500 },
    { name: "critical", value: 1_000_000_000 },
  ],
  noDataMinutes: 10,
  onMissingData: null,
  renotifyMinutes: 60,
  runbooks: [],
  createdAt: "2026-01-02T03:04:05+00:00",
  ...overrides,
})

const slo = (overrides: Partial<DatadogSlo> = {}): DatadogSlo => ({
  id: "abc123",
  name: "Checkout availability",
  description: null,
  type: "monitor",
  tags: ["team:payments"],
  groups: [],
  monitorIds: ["7", "8"],
  targets: [{ timeframe: "30d", target: "99.90", warning: "99.95" }],
  indicator: [],
  queries: [],
  createdAt: null,
  updatedAt: null,
  ...overrides,
})

const textOf = (
  files: Array<{ path: string; content: string }>,
  path: string,
) => {
  const file = files.find((item) => item.path === path)
  if (!file) throw new Error(`No file ${path}`)
  return file.content
}
const frontMatter = (content: string) => parse(content.split("---\n")[1] ?? "")

const team = (content: {
  services?: DatadogService[]
  monitors?: DatadogMonitor[]
  slos?: DatadogSlo[]
}) =>
  datadogTeamFiles("payments", {
    origin,
    services: [],
    monitors: [],
    slos: [],
    ...content,
  })

describe("Datadog files", () => {
  it("writes a service with its teams, code, links, and contacts, and no email address", () => {
    const files = team({ services: [service()] })
    const content = textOf(files, "datadog/teams/payments/services/checkout.md")

    expect(frontMatter(content)).toEqual({
      source: "datadog",
      type: "service",
      datadog_site: "datadoghq.eu",
      datadog_org: "org-1",
      title: "Checkout",
      service: "checkout",
      teams: ["payments", "platform"],
      tier: "1",
      lifecycle: "production",
      code_locations: [
        {
          repository: "https://github.com/acme/shop",
          paths: ["services/checkout/**"],
        },
      ],
      tags: ["env:prod"],
    })
    expect(content).toContain(
      "- runbook: [Runbook](https://wiki.example.com/x?id=3)",
    )
    expect(content).toContain(
      "- slack: [Payments channel](https://acme.slack.com/archives/C1)",
    )
    expect(content).toContain(
      "- [https://github.com/acme/shop](https://github.com/acme/shop): `services/checkout/**`",
    )
    expect(content).not.toContain("team@example.com")
    expect(textOf(files, "datadog/teams/payments/team.md")).toContain(
      "- [checkout](services/checkout.md)",
    )
  })

  it("writes a monitor with its query, thresholds, handles, and runbook, and no email address", () => {
    const content = textOf(
      team({ monitors: [monitor()] }),
      "datadog/teams/payments/monitors/7.md",
    )

    expect(frontMatter(content)).toMatchObject({
      type: "monitor",
      monitor_id: "7",
      title: "[Prod] Checkout errors",
      url: "https://app.datadoghq.eu/monitors/7",
      services: ["checkout"],
      teams: ["payments"],
      priority: 2,
    })
    // A long number in a query or a threshold is not a phone number.
    expect(content).toContain("{service:checkout} > 1000000000")
    expect(content).toContain("- critical: 1000000000\n- warning: 500")
    expect(content).toContain("[runbook](https://wiki.example.com/pages?id=9)")
    expect(content).toContain("@slack-payments @pagerduty-Checkout")
    expect(content).toContain("{{#is_alert}}")
    expect(content).not.toContain("example.com\n")
    expect(content).not.toMatch(/jo\.smith/)
  })

  it("writes an SLO in the same way when its monitors are in the scope or not", () => {
    const one = slo({
      indicator: ["Good events: a"],
      queries: [{ name: "a", query: "sum:web.hits{*}.as_count()" }],
    })
    const path = "datadog/teams/payments/slos/abc123.md"
    const content = textOf(team({ monitors: [monitor()], slos: [one] }), path)
    expect(content).toContain("- 30d: 99.90%, warning at 99.95%")
    expect(content).toContain(
      "- [Monitor 7](https://app.datadoghq.eu/monitors/7)",
    )
    expect(content).toContain("sum:web.hits{*}.as_count()")
    expect(frontMatter(content).monitors).toEqual(["7", "8"])
    expect(textOf(team({ slos: [one] }), path)).toBe(content)
  })

  it("keeps the good links of a message when another link is relative or not safe", () => {
    const content = textOf(
      team({
        monitors: [
          monitor({
            message:
              "# Steps\n[runbook](https://wiki.example.com/r), [graph](/dash/1), [local](docs/x.md), [old](http://x.example/), `a[0](x)`",
          }),
        ],
      }),
      "datadog/teams/payments/monitors/7.md",
    )
    expect(content).toContain(
      "# Steps\n[runbook](https://wiki.example.com/r), [graph](https://app.datadoghq.eu/dash/1), local, old, `a[0](x)`",
    )
  })

  it("does not write a refused URL as the text of its own link", () => {
    const url = "https://hooks.example.com/x?token=SECRET"
    const files = team({
      services: [
        service({
          links: [{ name: null, type: "doc", url }],
          contacts: [
            { name: url, type: "chat", contact: url },
            { name: null, type: "slack", contact: "#payments" },
          ],
          onCall: [url],
        }),
      ],
      monitors: [
        monitor({
          name: "Errors api_key=SECRET",
          query: "logs(token=SECRET) > 1",
          runbooks: [{ name: null, url }],
        }),
      ],
    })
    for (const { content } of files) expect(content).not.toContain("SECRET")
    const content = textOf(files, "datadog/teams/payments/services/checkout.md")
    expect(content).toContain("- doc: (link removed)")
    expect(content).toContain("- slack: #payments")
  })

  it("removes an address in full-width characters, and a mailbox named git", () => {
    const content = textOf(
      team({
        monitors: [
          monitor({
            name: "Ask tanaka\uFF20example.co.jp",
            query: 'logs("@user:git@example.com") > 1',
            message:
              "tanaka\uFF20example.co.jp or git@example.com, clone git@github.com:acme/web.git",
          }),
        ],
      }),
      "datadog/teams/payments/monitors/7.md",
    )
    expect(content).not.toMatch(/tanaka|git@example/)
    expect(content).toContain("clone git@github.com:acme/web.git")
  })

  it("reads the repository and the folder of a GitHub link", () => {
    const content = textOf(
      team({
        services: [
          service({
            code: [],
            links: [
              {
                name: null,
                type: "repo",
                url: "https://github.com/acme/shop/tree/main/services/checkout",
              },
            ],
          }),
        ],
      }),
      "datadog/teams/payments/services/checkout.md",
    )
    expect(frontMatter(content).code_locations).toEqual([
      {
        repository: "https://github.com/acme/shop",
        paths: ["services/checkout"],
      },
    ])
  })

  it("writes the text cells of a notebook and the title of each graph", () => {
    const { path, content } = datadogNotebookFile(origin, {
      id: "42",
      name: "Payments runbook",
      type: "runbook",
      createdAt: "2026-01-02T00:00:00+00:00",
      updatedAt: "2026-02-03T00:00:00+00:00",
      cells: [
        {
          type: "markdown",
          title: null,
          text: "## Restart\n\nAsk jo@example.com.\n\n![shot](https://api.datadoghq.eu/x/y.png?sig=abc)\n\n<script>x</script>",
        },
        { type: "timeseries", title: "Error rate", text: null },
        { type: "timeseries", title: null, text: null },
      ],
    })
    expect(path).toBe("datadog/notebooks/42/notebook.md")
    expect(content).toContain("## Restart")
    expect(content).toContain("Graph: Error rate")
    expect(content).toContain("(Image: shot)")
    expect(content).not.toMatch(/jo@example|sig=|<script>/)
  })

  it("removes credentials and email addresses in every text field", () => {
    const address = "jo.smith@example.com"
    const files = team({
      services: [
        service({
          displayName: address,
          description: address,
          owners: ["payments", address],
          tags: [`owner:${address}`],
          links: [
            {
              name: address,
              type: "doc",
              url: `https://x.example/?u=${address}`,
            },
          ],
          contacts: [{ name: null, type: "chat", contact: address }],
        }),
      ],
      monitors: [
        monitor({
          name: address,
          query: `logs("@usr.email:${address}").rollup("count").last("5m") > 1`,
          tags: ["team:payments", `owner:${address}`],
          escalationMessage: `@${address}`,
          runbooks: [{ name: address, url: "https://u:p@x.example/" }],
        }),
      ],
      slos: [slo({ name: address, description: address, groups: [address] })],
    })
    for (const { content } of files) {
      expect(content).not.toMatch(/jo\.smith|u:p@/)
      expect(content).not.toMatch(/@example\.com/)
    }
  })

  it("gives the same text for the same definitions in another order", () => {
    const one = service({ tags: ["b:1", "a:1"], owners: ["payments", "ops"] })
    const two = service({ tags: ["a:1", "b:1"], owners: ["ops", "payments"] })
    const other = service({ id: "2", name: "api" })
    expect(team({ services: [one, other] })).toEqual(
      team({ services: [other, two] }),
    )
  })

  it("keeps each name in its own folder and inside the managed path", () => {
    expect(datadogServiceRoot("a/b")).not.toBe(datadogServiceRoot("a-b"))
    expect(datadogServiceRoot("a:b")).not.toBe(datadogServiceRoot("a/b"))
    expect(datadogTeamRoot("Payments")).toBe(datadogTeamRoot("payments"))
    const paths = team({
      services: [
        service({ name: "../../evil", namespace: "x/y" }),
        service({ name: "checkout", namespace: "eu" }),
        service(),
      ],
    }).map((file) => file.path)
    expect(new Set(paths).size).toBe(4)
    for (const path of paths)
      expect(path).toMatch(/^datadog\/teams\/payments\/(services\/)?[^/]+\.md$/)
  })

  it("says that the catalog has no definition of a selected service", () => {
    const files = datadogServiceFiles("legacy", {
      origin,
      services: [],
      monitors: [monitor()],
      slos: [],
    })
    expect(files.map((file) => file.path)).toEqual([
      "datadog/services/legacy/service.md",
      "datadog/services/legacy/monitors/7.md",
    ])
    expect(files[0]?.content).toContain("has no definition of this service")
  })
})
