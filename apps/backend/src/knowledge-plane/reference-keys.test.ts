import { describe, expect, it } from "vitest"
import { stringify } from "yaml"

import { sentryIssueDedupKey } from "../domain/codeIngestion/referenceResolver.js"
import { withoutOwnSentryId } from "../domain/workspaces/mirror-units.js"
import { sentryProjectFiles } from "../services/sentry/converter.js"
import { shopIssue as issue, SHOP_SOURCE_PATH } from "../test/github-issue.js"
import { parseKnowledgeFile, workspaceBlobPath } from "./parse-file.js"
import { textsOfKey } from "./reference-keys.js"

const SHOP = "https://github.com/acme/shop"

function referencesOf(
  path: string,
  content: string,
  sourceRepositories = new Map([[SHOP_SOURCE_PATH, SHOP]]),
) {
  const parsed = parseKnowledgeFile({
    workspaceId: "ws_mentions",
    blobPath: workspaceBlobPath("https://github.com/acme/context.git", ""),
    path,
    content,
    sourceRepositories,
  })
  if (parsed.kind !== "unit") throw new Error(`No unit: ${parsed.kind}`)
  return parsed.references
}

/** The `MENTIONS` links of a file as `[key, confidence]`, sorted. */
function mentions(path: string, content: string) {
  return referencesOf(path, content)
    .links.filter((link) => link.predicate === "MENTIONS")
    .map((link) => [link.key, link.confidence] as const)
    .sort(([a], [b]) => a.localeCompare(b))
}

/** A knowledge unit file of a kind and a name. */
const unit = (kind: string, name: string) =>
  `---\n${stringify({ kind, name })}---\n# ${name}\n`

describe("issue mentions (CTX-1502)", () => {
  it("a knowledge unit states the key of its name, and an operation also the keys of its method and path", () => {
    expect(
      referencesOf("knowledge/libraries/a.md", unit("Library", "Client-Lib"))
        .keys,
    ).toEqual(["name:client-lib"])
    expect(
      referencesOf(
        "knowledge/operations/b.md",
        unit("Operation", "GET /orders/{orderId}/"),
      ).keys,
    ).toEqual([
      "name:get /orders/{orderid}/",
      "op:GET /orders/{}",
      "oppath:/orders/{}",
    ])
    // A unit of a kind that is not code knowledge states no name key.
    expect(
      referencesOf("knowledge/instructions/c.md", unit("InstructionUnit", "x"))
        .keys,
    ).toEqual([])
  })

  it("an issue mentions each path, operation, label, code span and specific name of its text, with the confidence of the rule", () => {
    const { path, content } = issue({
      title: "checkout: totals are wrong for each kind of order",
      labels: ["area/billing", "bug"],
      body: [
        "The cache in packages/client-lib/src/cache.ts is stale after",
        "GET /orders/{orderId} and a call to /api/v1/orders or `/status/`.",
        "DELETE /api/v1/carts works, and POST `/carts` and PATCH `/items/` too.",
        "The `order-worker` also uses client-lib, not `x`, `db` or `HOME`.",
        "The page docs/guide/payment-service.md names no unit, nor @ops-team.",
        "See https://example.com/docs/guide.md for the guide.",
        "It is not in ./local/config.yaml, k8s.io/client/x.go or HTTP/1.1.",
        "```",
        "panic at apps/api/main.go:12 in fence_only_name",
        "```",
      ].join("\n"),
    })
    expect(mentions(path, content)).toEqual([
      [`changed:${SHOP}#apps`, 0.9],
      [`changed:${SHOP}#apps/api`, 0.9],
      [`changed:${SHOP}#docs`, 0.9],
      [`changed:${SHOP}#docs/guide`, 0.9],
      [`changed:${SHOP}#packages`, 0.9],
      [`changed:${SHOP}#packages/client-lib`, 0.9],
      [`changed:${SHOP}#packages/client-lib/src`, 0.9],
      ["name:billing", 0.8],
      ["name:client-lib", 0.7],
      ["name:order-worker", 0.8],
      ["op:DELETE /api/v1/carts", 0.9],
      ["op:GET /orders/{}", 0.9],
      ["op:PATCH /items", 0.9],
      ["op:POST /carts", 0.9],
      ["oppath:/api/v1/orders", 0.8],
      ["oppath:/status", 0.8],
    ])
  })

  it("a file path names the folders in the repository of the source of the issue, and a permalink in its own repository", () => {
    const { path, content } = issue({
      title: "Slow",
      body: "In a/b.ts and https://github.com/acme/other/blob/main/lib/c.ts#L3.",
    })
    const keys = (sources: Map<string, string>) =>
      referencesOf(path, content, sources)
        .links.filter((link) => link.predicate === "MENTIONS")
        .map((link) => link.key)
        .sort()
    expect(
      keys(new Map([[SHOP_SOURCE_PATH, "https://github.com/acme/fork"]])),
    ).toEqual([
      "changed:https://github.com/acme/fork#a",
      "changed:https://github.com/acme/other#lib",
    ])
  })

  it("a file that is not an issue mentions nothing", () => {
    expect(
      mentions("notes/a.md", "---\ntitle: A\n---\n# A\n\nSee `client-lib`.\n"),
    ).toEqual([])
  })
})

/**
 * The names of the knowledge units that an issue mentions: the `MENTIONS`
 * links of the issue whose key is a key of a unit, as the read joins them.
 */
function mentionedUnits(
  text: { title: string; body: string },
  units: [kind: string, name: string][],
) {
  const { path, content } = issue(text)
  const linked = new Set(mentions(path, content).map(([key]) => key))
  return units
    .filter(([kind, name], index) =>
      referencesOf(`knowledge/units/${index}.md`, unit(kind, name)).keys.some(
        (key) => linked.has(key),
      ),
    )
    .map(([, name]) => name)
}

describe("issue mentions in code and plain product names (CTX-1579)", () => {
  // Text from public issues of rust-lang/rust, backstage/backstage and
  // kubernetes/kubernetes.
  it("the root of a path in fenced code or a code span names a crate", () => {
    const units: [string, string][] = [
      ["Library", "build_helper"],
      ["Library", "run_make_support"],
      ["Library", "rustfix"],
      ["Service", "x"],
      ["Service", "git"],
    ]
    expect(
      mentionedUnits(
        {
          title: "`./x check` being killed may leave `.git/index.lock` file",
          body: [
            "Stack trace:",
            "```",
            "   7: build_helper::git::run_git_diff_index::<build_helper::git::changes_since::{closure#0}>",
            "   9: std::collections::hash::map::Entry::or_insert_with<enum2$<build_helper::git::PathFreshness>>",
            "```",
            "The test uses `x::run` and `rustfix::apply_suggestions` too.",
          ].join("\n"),
        },
        units,
      ),
    ).toEqual(["build_helper", "rustfix"])
    expect(
      mentionedUnits(
        {
          title: "Fingerprints of the full IR and the summary index differ",
          body: "```rust\nuse run_make_support::{llvm_bcanalyzer, rustc};\n```\n",
        },
        units,
      ),
    ).toEqual(["run_make_support"])
  })

  it("a method and a path name an operation, in lowercase only in a code span", () => {
    const units: [string, string][] = [
      ["Operation", "GET /entities"],
      ["Operation", "POST /entities"],
    ]
    expect(
      mentionedUnits(
        {
          title: "There is no ordering in the OwnerPicker",
          body: "Option B: add a default `orderFields` filter to the `catalog-backend.createRouter() get /entities`.",
        },
        units,
      ),
    ).toEqual(["GET /entities"])
    // In the prose, a lowercase method is a verb.
    expect(
      mentionedUnits(
        {
          title: "Owners are not sorted",
          body: "With a static token you get /entities in no order.",
        },
        units,
      ),
    ).toEqual([])
  })

  it("a capitalized name of two or more words, and a word before API, name a unit", () => {
    const units: [string, string][] = [
      ["API", "Catalog API"],
      ["API", "Kubernetes API"],
      ["API", "Notifications API"],
      ["Database", "Amazon S3"],
      ["Database", "Google Cloud Storage"],
      ["API", "Scaffolder API"],
    ]
    expect(
      mentionedUnits(
        {
          title: "Improve the Software Template API Documentation",
          body: [
            "It would be great if it was more like what we have for the Catalog API.",
            "The notifications API accepts a payload.metadata field.",
            "Docs may go to cloud storage services such as Amazon S3 SDK or Azure Blob Storage.",
            "The module sets impersonation headers when calling the kubernetes api to fetch.",
          ].join("\n"),
        },
        units,
      ),
    ).toEqual([
      "Catalog API",
      "Kubernetes API",
      "Notifications API",
      "Amazon S3",
    ])
  })

  it("a word before backend or frontend names a backend or a frontend package", () => {
    const units: [string, string][] = [
      ["Service", "@backstage/plugin-notifications-backend"],
      ["Service", "@backstage/plugin-mcp-actions-backend"],
      ["Library", "@backstage/plugin-notifications-node"],
      ["Library", "@backstage/plugin-kubernetes-backend"],
    ]
    expect(
      mentionedUnits(
        {
          title: "Notifications backend does not persist payload.metadata",
          body: "The MCP Actions Backend returns 401. The notifications node package is fine.",
        },
        units,
      ),
    ).toEqual([
      "@backstage/plugin-notifications-backend",
      "@backstage/plugin-mcp-actions-backend",
    ])
  })

  it("a common word, a short name or a generic phrase makes no edge", () => {
    const units: [string, string][] = [
      ["Infrastructure", "Kubernetes"],
      ["Infrastructure", "Docker"],
      ["Library", "api"],
      ["Library", "kind"],
      ["Service", "x"],
      ["Library", "metrics"],
      ["API", "Health API"],
      ["Service", "Expected Behavior"],
      ["Service", "example-backend"],
      ["Service", "app-frontend"],
    ]
    expect(
      mentionedUnits(
        {
          title: "Kubernetes: kubelet restarts the pod",
          body: [
            "Docker runs the node. The API returns 500, and this API is slow.",
            "The backend and a new frontend are fine.",
            "### Expected Behavior",
            "The health of the pod is fine.",
            "```yaml",
            "kind: Pod",
            "metadata:",
            "  name: metrics",
            "```",
            "```",
            "x::main at std::panicking::panic",
            "```",
          ].join("\n"),
        },
        units,
      ),
    ).toEqual([])
  })
})

/** The `LINKS_TO` keys of a file to a GitHub issue or pull request. */
function githubLinkKeys(path: string, content: string) {
  return referencesOf(path, content)
    .links.filter(
      (link) => link.predicate === "LINKS_TO" && link.key.startsWith("ghn:"),
    )
    .map((link) => link.key)
}

describe("GitHub cross-references in the text (CTX-1900)", () => {
  it("#N and GH-N name an issue or a pull request of the repository of the file, and owner/repo#N one of any repository", () => {
    const { path, content } = issue({
      number: 5,
      title: "Checkout totals",
      body: [
        "This may depend on elements of #1164, see also (#12).",
        "Upstream: zulip/zulip#24044 and Acme/Docs.Site#3.",
        "Reported first as GH-77.",
      ].join("\n"),
    })
    expect(githubLinkKeys(path, content).sort()).toEqual([
      "ghn:acme/docs.site#3",
      "ghn:acme/shop#1164",
      "ghn:acme/shop#12",
      "ghn:acme/shop#77",
      "ghn:zulip/zulip#24044",
    ])
  })

  it("#N, owner/repo#N and the full URL of one item give one link", () => {
    const { path, content } = issue({
      number: 5,
      title: "Checkout totals",
      body: [
        "See #9, acme/shop#9, GH-9 and https://github.com/acme/shop/pull/9.",
        "The issue itself, #5, is not a link.",
      ].join("\n"),
    })
    expect(githubLinkKeys(path, content)).toEqual(["ghn:acme/shop#9"])
  })

  it("code, a hex color, a heading, an HTML entity and a URL fragment make no link", () => {
    const { path, content } = issue({
      number: 5,
      title: "Checkout totals",
      body: [
        "## 12 steps",
        "The color #fff, #a1b2c3 or #12abef is wrong, and #0 is no issue.",
        "In code: `fix #33` and `acme/shop#34`.",
        "An entity &#35; and C#7 and issue#8.",
        "The page https://example.com/docs and its anchor https://example.com/docs#41 name no issue.",
        "```",
        "see #44 and GH-45 and acme/shop#46",
        "```",
        "A span over two lines: ``fix",
        "#47 `here` `` and a link [#48](#48-steps) or [guide](docs/setup.md#49).",
        "",
        "> ```",
        "> see #50",
        "> ```",
        "",
        "```",
        "a fence with no end: #51",
      ].join("\n"),
    })
    expect(githubLinkKeys(path, content)).toEqual([])
  })

  it("a GitHub mirror file with no valid repository in its front matter takes it from its path", () => {
    expect(
      githubLinkKeys(
        "github/issues/acme/shop/5.md",
        "---\ntitle: Totals\n---\n\nSee #1164 and GH-77.\n",
      ).sort(),
    ).toEqual(["ghn:acme/shop#1164", "ghn:acme/shop#77"])
    expect(
      githubLinkKeys(
        "github/pulls/acme/shop/6--PR_x.md",
        "---\nrepository: 7\n---\n\nFixes #5.\n",
      ),
    ).toEqual(["ghn:acme/shop#5"])
  })

  it("a chat thread has no repository, so only owner/repo#N names an item", () => {
    expect(
      githubLinkKeys(
        "slack/channels/eng--C1/threads/2026/09/1700000000.000100/thread.md",
        "# Thread\n\nIs #1164 fixed? It blocks zulip/zulip#24044.\n",
      ),
    ).toEqual(["ghn:zulip/zulip#24044"])
  })

  it("a reference in the label of a link to a page with no key names an item", () => {
    const { path, content } = issue({
      number: 5,
      title: "Checkout totals",
      body: [
        "As suggested at [#design > Add a filter #34 @ 💬](https://chat.example.com/#narrow/channel/101-design/topic/Add.20a.20filter.20.2334/near/21),",
        "and in [**GH-35** and `#36`](https://chat.example.com/#narrow/topic/x) and [zulip/zulip#37](http://forum.example.com/t/x).",
        "Also [#38 and its friends]( https://chat.example.com/#narrow/channel/38/topic/x), and [#39][topic], and [#41](https://chat.example.com/?channel=41).",
        `A long name: [#40 ${"word ".repeat(100)}](https://chat.example.com/a).`,
        "The channel [#design](https://chat.example.com/#narrow/channel/101-design) and the issue [#5](https://chat.example.com/a).",
        "",
        "[topic]: https://chat.example.com/#narrow/topic/y",
      ].join("\n"),
    })
    expect(githubLinkKeys(path, content).sort()).toEqual([
      "ghn:acme/shop#34",
      "ghn:acme/shop#35",
      "ghn:acme/shop#38",
      "ghn:acme/shop#39",
      "ghn:acme/shop#40",
      "ghn:acme/shop#41",
      "ghn:zulip/zulip#37",
    ])
  })

  it("a reference in the label of a link that names an item of its own gives no more links", () => {
    const { path, content } = issue({
      number: 5,
      title: "Checkout totals",
      body: [
        "- [cart #61](https://github.com/acme/cart/issues/7)",
        "- [#62](https://linear.app/acme/issue/ENG-1/totals)",
        "- [#63](https://acme.slack.com/archives/C1/p1700000000000100)",
        // The page of an item with this number in another tracker.
        "- [Bug #64](https://bugs.example.com/show_bug.cgi?id=64)",
        "- [#65](https://gitlab.example.com/acme/shop/-/issues/65#note_1)",
        "- [#71](https://bugs.example.com/+bug/71/)",
        // A path, and a URL as the label.
        "- [#66](../cart/66.md) and [#67]()",
        "- [https://example.com/?q=#68](https://example.com/?q=#68)",
        "- `[#69](https://chat.example.com/a)`",
        "- [#70][cart]",
        "",
        "[cart]: https://github.com/acme/cart/issues/8",
      ].join("\n"),
    })
    expect(githubLinkKeys(path, content)).toEqual([
      "ghn:acme/cart#7",
      "ghn:acme/cart#8",
    ])
  })

  it("only a GitHub issue or pull request takes a reference from the label of a link", () => {
    expect(
      githubLinkKeys(
        "slack/channels/eng--C1/threads/2026/09/1700000000.000100/thread.md",
        "# Thread\n\nSee [zulip/zulip#24044](https://chat.example.com/a).\n",
      ),
    ).toEqual([])
  })
})

describe("Sentry issue files (CTX-2291)", () => {
  const input: Parameters<typeof sentryProjectFiles>[0] = {
    organizationSlug: "acme",
    project: {
      id: "1",
      slug: "web-app",
      name: "Web App",
      platform: null,
      teams: [],
    },
    issues: [
      {
        id: "4501",
        shortId: "WEB-APP-12",
        title: "TypeError: cart is undefined, see ENG-7 and APP-123",
        culprit: null,
        url: "https://acme.sentry.io/issues/4501/",
        level: "error",
        status: "resolved",
        substatus: null,
        firstSeen: null,
        lastSeen: null,
        count: 1,
        file: null,
        function: null,
        assignee: null,
        fix: {
          release: null,
          nextRelease: false,
          commit: {
            sha: "abc1234def5678",
            repositoryUrl: "https://github.com/acme/shop",
            pullRequest: {
              number: "17",
              title: null,
              url: "https://github.com/acme/shop/pull/17",
            },
          },
        },
        tickets: [],
      },
    ],
  }
  const [, file] = sentryProjectFiles(input)

  it("states the keys of its number and its short id, and links its pull request", () => {
    if (!file) throw new Error("no Sentry file")
    const { keys, links } = referencesOf(file.path, file.content)
    expect(keys).toEqual(["iss:sentry:acme/4501", "iss:sentry:acme/WEB-APP-12"])
    const linked = links.map((link) => link.key)
    expect(linked).toContain("ghn:acme/shop#17")
    // `APP-12` in the short id is no Linear issue. `ENG-7` and `APP-123` in
    // the title are.
    expect(linked.filter((key) => key.startsWith("iss:linear:"))).toEqual([
      expect.stringContaining("ENG-7"),
      expect.stringContaining("APP-123"),
    ])
  })

  it("states the key of its number when Sentry gives no URL", () => {
    const [, noUrl] = sentryProjectFiles({
      ...input,
      issues: input.issues.map((issue) => ({ ...issue, url: null })),
    })
    if (!noUrl) throw new Error("no Sentry file")
    expect(referencesOf(noUrl.path, noUrl.content).keys.toSorted()).toEqual([
      "iss:sentry:acme/4501",
      "iss:sentry:acme/WEB-APP-12",
    ])
  })

  it.each(["4501", "WEB-APP-12"])(
    "gives a text that a link to the issue %s holds",
    (id) => {
      const url = `https://acme.sentry.io/issues/${id}/events/1/`
      const [text] = textsOfKey(sentryIssueDedupKey("acme", id), "a.md")
      expect(url).toContain(text)
    },
  )

  it("reads the label of a Sentry link as a part of the link", () => {
    const { links } = referencesOf(
      "github/pulls/acme/shop/18.md",
      "Fixes [SHOP-12](https://acme.sentry.io/issues/4501/) and ENG-7.\n",
    )
    const linked = links.map((link) => link.key)
    expect(linked).toContain("iss:sentry:acme/4501")
    expect(linked.filter((key) => key.startsWith("iss:linear:"))).toEqual([
      expect.stringContaining("ENG-7"),
    ])
  })

  it("keeps a longer Linear identifier that starts with the short id", () => {
    const path = "sentry/projects/shop/issues/SHOP-12.md"
    expect(withoutOwnSentryId(path, "SHOP-12: see SHOP-123")).toBe(
      "       : see SHOP-123",
    )
  })
})
