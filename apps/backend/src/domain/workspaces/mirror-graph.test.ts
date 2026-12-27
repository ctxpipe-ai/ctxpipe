import { describe, expect, it } from "vitest"

import {
  azureDevOpsContentRoot,
  wikiFiles,
  workItemFile,
} from "../../services/azure-devops/converter.js"
import { buildkitePipelineFiles } from "../../services/buildkite/converter.js"
import { toConfluenceMarkdownFile } from "../../services/confluence/converter.js"
import { createConnectorAssetBytePool } from "../../services/connectors/assets.js"
import {
  googleDriveFileChanges,
  googleDriveFileRoot,
} from "../../services/google-drive/converter.js"
import {
  type LinearIssueForMirror,
  renderLinearEntity,
  renderLinearIssue,
} from "../../services/linear/converter.js"
import { linearRootPath } from "../../services/linear/source-adapter.js"
import { pagerdutyIncidentMirrorFiles } from "../../services/pagerduty/converter.js"
import {
  plainArticleFile,
  plainThreadFile,
} from "../../services/plain/converter.js"
import type { SharePointItem } from "../../services/sharepoint/client.js"
import {
  sharePointDocumentFile,
  sharePointPageFile,
} from "../../services/sharepoint/converter.js"
import {
  toSlackChannelIndexFile,
  toSlackThreadMarkdownFile,
} from "../../services/slack/converter.js"
import { shopIssue } from "../../test/github-issue.js"
import { GOOGLE_DRIVE_MIME_TYPES } from "../workspace-sources/providers/google-drive.js"
import { claimsUpgradeRemainder } from "./hydrate-write-jobs.js"
import {
  hydrateKnowledgeTree,
  hydrateUnitsToProjectionClaims,
  resolveHydrateLink,
} from "./hydrate.js"
import { computeWorkspaceGraphQuality } from "./workspace-graph.js"

const WORKSPACE_URL = "https://github.com/acme/context"

/** Puts a Linear walk file under its team root, as the source sync does. */
function underTeam(file: { path: string; content: string }, key: string) {
  return {
    path: `${linearRootPath({ kind: "team", key })}${file.path.slice("linear/".length)}`,
    content: file.content,
  }
}

function issue(
  overrides: Partial<LinearIssueForMirror> & {
    id: string
    identifier: string
  },
): LinearIssueForMirror {
  return {
    title: "An issue",
    url: `https://linear.app/acme/issue/${overrides.identifier}/an-issue`,
    priorityLabel: "No priority",
    teamKey: "ENG",
    labels: [],
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
    completedAt: null,
    canceledAt: null,
    comments: [],
    attachments: [],
    ...overrides,
  }
}

const confluencePages = [
  { id: "100", title: "Home", parentId: null },
  { id: "101", title: "Runbook", parentId: "100" },
  { id: "102", title: "Payments design", parentId: "100" },
  { id: "103", title: "Draft notes", parentId: "100" },
]

function confluencePage(pageId: string, title: string, bodyStorage: string) {
  return toConfluenceMarkdownFile({
    spaceKey: "ENG",
    pageId,
    title,
    bodyStorage,
    pages: confluencePages,
    // Page 103 is not in the scope, so it is not mirrored.
    selectedIds: new Set(["101", "102"]),
    pathRootSkipPageIds: new Set(["100"]),
  })
}

function mirrorFixture() {
  const project = underTeam(
    renderLinearEntity({
      directory: "projects",
      type: "project",
      id: "proj-uuid-1",
      title: "Payments revamp",
      url: "https://linear.app/acme/project/payments-revamp-1a2b3c4d5e6f",
      body: "Ship the new ledger.",
    }),
    "ENG",
  )
  const eng1 = underTeam(
    renderLinearIssue(
      issue({
        id: "issue-uuid-1",
        identifier: "ENG-1",
        title: "Build the ledger",
        description: [
          "Blocked by [ENG-2](https://linear.app/acme/issue/ENG-2/fix-rounding).",
          "Part of https://linear.app/acme/project/payments-revamp-1a2b3c4d5e6f/overview.",
          "Design: https://acme.atlassian.net/wiki/spaces/ENG/pages/102/Payments+design",
          "Also see [OPS-9](https://linear.app/acme/issue/OPS-9/not-mirrored) and https://example.com/spec.",
        ].join("\n"),
      }),
    ),
    "ENG",
  )
  const eng2 = underTeam(
    renderLinearIssue(
      issue({ id: "issue-uuid-2", identifier: "ENG-2", title: "Fix rounding" }),
    ),
    "ENG",
  )
  const runbook = confluencePage(
    "101",
    "Runbook",
    [
      "<p>Read the ",
      '<ac:link><ri:page ri:content-title="Payments design" /><ac:plain-text-link-body><![CDATA[design]]></ac:plain-text-link-body></ac:link>',
      ", the ",
      '<ac:link><ri:page ri:content-title="Draft notes" /><ac:plain-text-link-body><![CDATA[draft]]></ac:plain-text-link-body></ac:link>',
      ", and track it in ",
      '<a href="https://linear.app/acme/issue/ENG-1/build-the-ledger">ENG-1</a>.',
      ' Code lives in <a href="https://github.com/acme/context/blob/main/knowledge/payments.md">the notes</a>.</p>',
    ].join(""),
  )
  const design = confluencePage(
    "102",
    "Payments design",
    "<p>The ledger design.</p>",
  )
  const knowledge = {
    path: "knowledge/payments.md",
    content: "# Payments\n\nThe ledger notes.\n",
  }
  return { project, eng1, eng2, runbook, design, knowledge }
}

function hydrate(
  extra: ReadonlyArray<{ path: string; content: string }> = [],
  confluenceSiteHosts: ReadonlySet<string> = new Set(["acme.atlassian.net"]),
) {
  const fixture = mirrorFixture()
  const { units } = hydrateKnowledgeTree({
    workspaceId: "ws_mirror",
    workspaceUrl: WORKSPACE_URL,
    files: [...Object.values(fixture), ...extra],
    confluenceSiteHosts,
  })
  const claims = hydrateUnitsToProjectionClaims(units)
  const byPath = new Map(units.map((unit) => [unit.path, unit]))
  const unit = (path: string) => {
    const found = byPath.get(path)
    if (!found) throw new Error(`no unit at ${path}`)
    return found
  }
  const edges = claims.map((claim) => ({
    from: units.find((u) => u.servingId === claim.subjectId)?.path,
    to: units.find((u) => u.servingId === claim.objectId)?.path,
  }))
  return { fixture, units, claims, unit, edges }
}

describe("connector-mirror units in the Workspace graph", () => {
  it("writes the real mirror layouts that the fixture uses", () => {
    const { project, eng1, runbook, design } = mirrorFixture()
    expect(project.path).toBe(
      "linear/teams/ENG/projects/payments-revamp--proj-uuid-1.md",
    )
    expect(eng1.path).toBe("linear/teams/ENG/issues/eng-1--issue-uuid-1.md")
    expect(runbook.path).toBe("confluence/ENG/runbook--101.md")
    expect(design.path).toBe("confluence/ENG/payments-design--102.md")
  })

  it("gives each mirror unit a kind from its mirror path", () => {
    const { fixture, unit } = hydrate()
    expect(unit(fixture.eng1.path).kind).toBe("Issue")
    expect(unit(fixture.eng2.path).kind).toBe("Issue")
    expect(unit(fixture.project.path).kind).toBe("Project")
    expect(unit(fixture.runbook.path).kind).toBe("Page")
    expect(unit(fixture.design.path).kind).toBe("Page")
    expect(unit(fixture.knowledge.path).kind).toBeNull()
  })

  it("gives Notion page and database rows page kinds", () => {
    const page = {
      path: "notion/pages/planning--11111111-2222-3333-4444-555555555555/index.md",
      content:
        "---\nnotion_id: 11111111-2222-3333-4444-555555555555\n---\n# Planning\n",
    }
    const row = {
      path: "notion/databases/tasks--db-1/rows/prepare--22222222-3333-4444-5555-666666666666/index.md",
      content:
        "---\nnotion_id: 22222222-3333-4444-5555-666666666666\n---\n# Prepare\n",
    }
    const database = {
      path: "notion/databases/tasks--db-1/index.md",
      content: "---\nnotion_id: db-1\n---\n# Tasks\n",
    }
    const { unit } = hydrate([page, row, database])
    expect(unit(page.path).kind).toBe("Page")
    expect(unit(row.path).kind).toBe("Page")
    expect(unit(database.path).kind).toBe("Database")
  })

  it("links Notion page URLs by their page id", () => {
    const source = knowledge(
      "knowledge/notion-links.md",
      "https://www.notion.so/Planning-11111111222233334444555555555555",
    )
    const target = {
      path: "notion/pages/planning--11111111-2222-3333-4444-555555555555/index.md",
      content:
        "---\nnotion_id: 11111111-2222-3333-4444-555555555555\n---\n# Planning\n",
    }
    const { edges } = hydrate([source, target])
    expect(edges).toContainEqual({ from: source.path, to: target.path })
  })

  it("turns links between mirrored entities into edges", () => {
    const { fixture, edges } = hydrate()
    expect(edges).toEqual(
      expect.arrayContaining([
        { from: fixture.eng1.path, to: fixture.eng2.path },
        { from: fixture.eng1.path, to: fixture.project.path },
        { from: fixture.eng1.path, to: fixture.design.path },
        { from: fixture.runbook.path, to: fixture.design.path },
        { from: fixture.runbook.path, to: fixture.eng1.path },
        { from: fixture.runbook.path, to: fixture.knowledge.path },
      ]),
    )
  })

  it("keeps a link to an entity that is not mirrored external, with no edge", () => {
    const { fixture, units, claims, unit, edges } = hydrate()
    const ids = new Set(units.map((u) => u.servingId))
    for (const claim of claims) {
      expect(ids.has(claim.subjectId)).toBe(true)
      expect(ids.has(claim.objectId)).toBe(true)
    }
    // OPS-9, example.com, and the unselected Confluence page are not units.
    expect(
      edges.filter((edge) => edge.from === fixture.eng1.path),
    ).toHaveLength(3)
    expect(
      edges.filter((edge) => edge.from === fixture.runbook.path),
    ).toHaveLength(3)
    expect(unit(fixture.runbook.path).body).toContain("the draft, and")
  })

  it("leaves no mirror unit orphaned in the fixture", () => {
    const { units, claims } = hydrate()
    const quality = computeWorkspaceGraphQuality(units, claims)
    expect(quality.kinds).toEqual({
      Issue: 2,
      Project: 1,
      Page: 2,
      KnowledgeUnit: 1,
    })
    expect(quality.orphanUnits).toBe(0)
  })
})

function knowledge(path: string, body: string) {
  return { path, content: `# ${path}\n\n${body}\n` }
}

describe("reference resolution guards", () => {
  it("does not throw on malformed URLs, and they make no edge", () => {
    const odd = knowledge(
      "knowledge/odd.md",
      [
        "https://github.com/acme/context/blob/main/50%.md",
        "https://github.com/acme/context/blob/main/%E0%A4%A.md",
        "https://linear.app/acme/issue/%ZZ/x",
        "https://acme.atlassian.net/wiki/spaces/ENG/pages/10%2/x",
        "https://[broken/wiki/spaces/ENG/pages/102",
      ].join("\n"),
    )
    const { edges } = hydrate([odd])
    expect(edges.filter((edge) => edge.from === odd.path)).toEqual([])
  })

  it("links a blob URL only to the file at the path after the ref", () => {
    const links = knowledge(
      "knowledge/links.md",
      [
        "https://github.com/acme/context/blob/main/packages/foo/README.md",
        "https://github.com/acme/context/blob/main/knowledge/payments.md",
      ].join("\n"),
    )
    const { edges } = hydrate([
      links,
      { path: "README.md", content: "# Root\n" },
    ])
    expect(edges.filter((edge) => edge.from === links.path)).toEqual([
      { from: links.path, to: "knowledge/payments.md" },
    ])
  })

  it("joins a Confluence URL only on a site of the org's Confluence connection", () => {
    const own = knowledge(
      "knowledge/own-site.md",
      "https://acme.atlassian.net/wiki/spaces/ENG/pages/102",
    )
    const other = knowledge(
      "knowledge/other-site.md",
      "https://other.atlassian.net/wiki/spaces/ENG/pages/102/Payments+design",
    )
    const { edges, fixture } = hydrate([own, other])
    expect(edges).toContainEqual({ from: own.path, to: fixture.design.path })
    expect(edges.filter((edge) => edge.from === other.path)).toEqual([])

    const noSite = hydrate([own], new Set())
    expect(noSite.edges.filter((edge) => edge.from === own.path)).toEqual([])

    // A page id is unique only in its site, and the mirror path names no site.
    const twoSites = hydrate(
      [own],
      new Set(["acme.atlassian.net", "acme-eu.atlassian.net"]),
    )
    expect(twoSites.edges.filter((edge) => edge.from === own.path)).toEqual([])
  })

  it("joins a Linear URL only in the Linear workspace that the mirror names", () => {
    const own = knowledge(
      "knowledge/own-linear.md",
      "[ticket](https://linear.app/acme/issue/ENG-2/fix-rounding)",
    )
    const other = knowledge(
      "knowledge/other-linear.md",
      "[ticket](https://linear.app/other/issue/ENG-2/fix-rounding)",
    )
    const labelled = knowledge(
      "knowledge/other-linear-labelled.md",
      "[ENG-2](https://linear.app/other/issue/ENG-2)",
    )
    const { edges, fixture } = hydrate([own, other, labelled])
    expect(edges).toContainEqual({ from: own.path, to: fixture.eng2.path })
    expect(edges.filter((edge) => edge.from === other.path)).toEqual([])
    expect(edges.filter((edge) => edge.from === labelled.path)).toEqual([])
  })

  it("keeps the meaning of a `/` link that a person wrote", () => {
    const authored = knowledge(
      "knowledge/a/b.md",
      "[root](/knowledge/payments.md)",
    )
    expect(resolveHydrateLink("knowledge/a", "/knowledge/payments.md")).toBe(
      "knowledge/a/knowledge/payments.md",
    )
    const { edges, unit } = hydrate([authored])
    expect(edges.filter((edge) => edge.from === authored.path)).toEqual([])
    expect(claimsUpgradeRemainder([unit(authored.path)])).toBe(1)
  })

  it("asks for no claim in the file for a resolved URL", () => {
    const viaUrl = knowledge(
      "knowledge/via-url.md",
      "https://linear.app/acme/issue/ENG-2/fix-rounding",
    )
    const { edges, fixture, unit } = hydrate([viaUrl])
    expect(edges).toContainEqual({ from: viaUrl.path, to: fixture.eng2.path })
    expect(claimsUpgradeRemainder([unit(viaUrl.path)])).toBe(0)
  })
})

describe("Slack, PagerDuty, and Linear project-root mirror units", () => {
  const permalink = "https://acme.slack.com/archives/C123/p1700000000000100"
  const thread = toSlackThreadMarkdownFile({
    channelId: "C123",
    channelName: "payments",
    isPrivate: false,
    threadTs: "1700000000.000100",
    permalink,
    messages: [
      { ts: "1700000000.000100", userId: "U1", text: "Deploy broke." },
    ],
  })
  const channel = toSlackChannelIndexFile({
    channelId: "C123",
    channelName: "payments",
    isPrivate: false,
  })
  const [incident] = pagerdutyIncidentMirrorFiles({
    id: "PABC123",
    number: 7,
    title: "Ledger down",
    htmlUrl: "https://acme.pagerduty.com/incidents/PABC123",
    status: "resolved",
    serviceId: "PSVC1",
    alerts: [],
    notes: [],
  })
  const projectRoot = linearRootPath({ kind: "project", id: "proj-uuid-9" })
  const inProject = (file: { path: string; content: string }) => ({
    path: `${projectRoot}${file.path.slice("linear/".length)}`,
    content: file.content,
  })
  const projectIssue = inProject(
    renderLinearIssue(
      issue({
        id: "issue-uuid-9",
        identifier: "ENG-9",
        title: "Fix the deploy",
        description: `Thread: ${permalink}`,
      }),
    ),
  )
  const projectPage = inProject(
    renderLinearEntity({
      directory: "projects",
      type: "project",
      id: "proj-uuid-9",
      title: "Deploys",
      url: "https://linear.app/acme/project/deploys-9a8b7c6d5e4f",
    }),
  )

  it("writes the real layouts", () => {
    expect(thread.path).toBe(
      "slack/channels/payments--C123/threads/2023/11/1700000000.000100/thread.md",
    )
    expect(channel.path).toBe("slack/channels/payments--C123/index.md")
    expect(incident?.path).toBe("pagerduty/incidents/7--PABC123.md")
    expect(projectIssue.path).toBe(
      "linear/projects/proj-uuid-9/issues/eng-9--issue-uuid-9.md",
    )
    expect(projectPage.path).toBe(
      "linear/projects/proj-uuid-9/projects/deploys--proj-uuid-9.md",
    )
  })

  it("gives them kinds and joins a Slack permalink to the thread file", () => {
    if (!incident) throw new Error("no incident file")
    const { unit, edges } = hydrate([
      thread,
      channel,
      incident,
      projectIssue,
      projectPage,
    ])
    expect(unit(thread.path).kind).toBe("Thread")
    expect(unit(channel.path).kind).toBe("Channel")
    expect(unit(incident.path).kind).toBe("Incident")
    expect(unit(projectIssue.path).kind).toBe("Issue")
    expect(unit(projectPage.path).kind).toBe("Project")
    expect(edges).toContainEqual({ from: projectIssue.path, to: thread.path })
  })
})

describe("Buildkite mirror units", () => {
  const [pipeline, build] = buildkitePipelineFiles({
    organizationSlug: "acme",
    pipeline: {
      id: "pipeline-uuid",
      slug: "web-app",
      name: "Web App",
      url: "https://buildkite.com/acme/web-app",
      repository: "git@github.com:acme/web-app.git",
      defaultBranch: "main",
    },
    builds: [
      {
        id: "build-uuid",
        number: 42,
        url: "https://buildkite.com/acme/web-app/builds/42",
        state: "failed",
        branch: "main",
        commit: "abc1234def5678",
        createdAt: null,
        finishedAt: null,
        creatorName: null,
        pullRequestNumber: null,
        jobs: [],
      },
    ],
  })

  it("gives the pipeline and its builds kinds, and links them", () => {
    if (!pipeline || !build) throw new Error("no Buildkite files")
    const { unit, edges } = hydrate([pipeline, build])
    expect(unit(pipeline.path).kind).toBe("Pipeline")
    expect(unit(build.path).kind).toBe("Build")
    expect(edges).toContainEqual({ from: build.path, to: pipeline.path })
  })
})

describe("Plain mirror units", () => {
  const article = plainArticleFile({
    helpCenterId: "hc_1",
    article: {
      id: "hca_1",
      title: "Reset a password",
      slug: "reset-a-password",
      contentHtml: "<p>Steps</p>",
      groupName: null,
      createdAt: null,
      updatedAt: null,
    },
  })
  const thread = plainThreadFile({
    labelTypeId: "lt_1",
    thread: {
      id: "th_1",
      ref: "T-1",
      title: "Export fails",
      status: "TODO",
      priority: 2,
      customerName: null,
      labels: [],
      createdAt: null,
      updatedAt: null,
      messages: [],
      moreMessages: false,
    },
  })

  it("gives articles and threads their kinds", () => {
    const { unit } = hydrate([article, thread])
    expect(unit(article.path).kind).toBe("Article")
    expect(unit(thread.path).kind).toBe("Ticket")
  })
})

describe("Google Drive mirror units", () => {
  const driveFile = (id: string, title: string, text: string) => {
    const [index] = googleDriveFileChanges({
      file: {
        id,
        name: title,
        mimeType: GOOGLE_DRIVE_MIME_TYPES.document,
        createdTime: "2026-10-01T08:00:00.000Z",
        modifiedTime: "2026-10-14T08:00:00.000Z",
      },
      text,
      assetPool: createConnectorAssetBytePool(),
    })
    if (!index?.content) throw new Error("no Google Drive file")
    return {
      path: `${googleDriveFileRoot({ id, title })}${index.path}`,
      content: index.content,
    }
  }

  it("links a document to a picked file by each form of its URL", () => {
    const deck = driveFile("1DeckSlides0002", "Deck", "Slides")
    const plan = driveFile(
      "1PlanDoc000001",
      "Launch plan",
      "See [the deck](https://docs.google.com/presentation/d/1DeckSlides0002/edit#slide=id.p).",
    )
    const notes = driveFile(
      "1NotesDoc00003",
      "Notes",
      "See https://drive.google.com/file/d/1PlanDoc000001/view?usp=sharing and https://drive.google.com/open?id=1DeckSlides0002.",
    )
    const { unit, edges } = hydrate([deck, plan, notes])
    expect(unit(plan.path)).toMatchObject({
      kind: "Document",
      title: "Launch plan",
    })
    expect(edges).toContainEqual({ from: plan.path, to: deck.path })
    expect(edges).toContainEqual({ from: notes.path, to: plan.path })
    expect(edges).toContainEqual({ from: notes.path, to: deck.path })
  })
})

describe("Azure DevOps mirror units", () => {
  const project = {
    id: "11111111-2222-4333-8444-000000000001",
    name: "Web Shop",
  }
  const workItem = (
    id: number,
    description = "",
    parent?: number,
    organization = "acme",
  ) =>
    workItemFile({
      organization,
      root: azureDevOpsContentRoot(organization, project, "work-items"),
      item: {
        id,
        fields: {
          "System.Title": `Item ${id}`,
          "System.WorkItemType": "Bug",
          "System.Description": description,
        },
        relations: parent
          ? [
              {
                rel: "System.LinkTypes.Hierarchy-Reverse",
                url: `https://dev.azure.com/acme/_apis/wit/workItems/${parent}`,
                attributes: { name: "Parent" },
              },
            ]
          : [],
      },
      comments: [],
      attachments: [],
      copied: new Set(),
    })
  const pages = [
    { id: 1, path: "/Home" },
    { id: 2, path: "/Home/Rules" },
  ]
  const wiki = wikiFiles({
    organization: "acme",
    root: azureDevOpsContentRoot("acme", project, "wiki"),
    project,
    wiki: { id: "77777777-2222-4333-8444-000000000001", name: "Shop.wiki" },
    pages,
  })
  const page = (index: number, text: string) => {
    const found = pages[index]
    if (!found) throw new Error("no page")
    return wiki.fileOf(found, text)
  }

  it("gives work items and wiki pages kinds, and links them", () => {
    const epic = workItem(3)
    const bug = workItem(
      12,
      '<a href="https://dev.azure.com/acme/Web%20Shop/_wiki/wikis/Shop.wiki/2/Rules">rules</a>',
      3,
    )
    const home = page(0, "See #12 and [rules](/Home/Rules).")
    const rules = page(1, "Be kind")
    const { unit, edges } = hydrate([epic, bug, home, rules])
    expect(unit(bug.path)).toMatchObject({ kind: "Issue", title: "Item 12" })
    expect(unit(rules.path)).toMatchObject({ kind: "Page", title: "Rules" })
    expect(edges).toContainEqual({ from: bug.path, to: epic.path })
    expect(edges).toContainEqual({ from: bug.path, to: rules.path })
    expect(edges).toContainEqual({ from: home.path, to: bug.path })
    expect(edges).toContainEqual({ from: home.path, to: rules.path })
  })

  it.each([
    ["AB#12", "Fixes AB#12."],
    ["its URL", "See https://dev.azure.com/acme/_workitems/edit/12"],
    [
      "its URL with the project",
      "See https://dev.azure.com/acme/Web%20Shop/_workitems/edit/12/",
    ],
    [
      "its old URL",
      "See https://acme.visualstudio.com/Web%20Shop/_workitems/edit/12",
    ],
  ])("links a GitHub text that names a work item by %s", (_, body) => {
    const from = shopIssue({ title: "A change", body })
    const bug = workItem(12)
    expect(hydrate([from, bug]).edges).toContainEqual({
      from: from.path,
      to: bug.path,
    })
  })

  it.each([
    ["another number", "Fixes AB#123"],
    ["a longer word", "CRAB#12 and AB#12x"],
    [
      "another organization",
      "See https://dev.azure.com/other/_workitems/edit/12",
    ],
  ])("makes no link for %s", (_, body) => {
    const from = shopIssue({ title: "A change", body })
    expect(
      hydrate([from, workItem(12)]).edges.filter(
        (edge) => edge.from === from.path,
      ),
    ).toEqual([])
  })

  it("makes no link for AB#12 when two organizations have a work item 12", () => {
    const from = shopIssue({
      title: "A change",
      body: "Fixes AB#12, see https://dev.azure.com/acme/_workitems/edit/14",
    })
    const { edges } = hydrate([
      from,
      workItem(12),
      workItem(14),
      workItem(12, "", undefined, "acme-labs"),
    ])
    expect(edges.filter((edge) => edge.from === from.path)).toEqual([
      { from: from.path, to: workItem(14).path },
    ])
  })
})

describe("SharePoint mirror units", () => {
  const site = {
    id: "acme.sharepoint.com,11111111-2222-4333-8444-00000000000a,11111111-2222-4333-8444-00000000000b",
    name: "Handbook",
  }
  const host = "https://acme.sharepoint.com"
  const DOC = "33333333-2222-4333-8444-00000000000a"
  const page = (name: string, html = "") =>
    sharePointPageFile({
      site,
      copied: new Set(),
      page: {
        id: `55555555-2222-4333-8444-${name.length.toString().padStart(12, "0")}`,
        name: `${name}.aspx`,
        title: name,
        webUrl: `${host}/sites/handbook/SitePages/${name}.aspx`,
        createdDateTime: null,
        lastModifiedDateTime: null,
        lastModifiedBy: null,
        publishingState: null,
        description: null,
        canvasLayout: {
          verticalSection: { webparts: [{ innerHtml: html, data: null }] },
        },
      },
    })
  const document = (id: string, name: string, webUrl: string) =>
    sharePointDocumentFile({
      site,
      library: { id: "b!AcmeHandbookDocumentsLibrary", name: "Documents" },
      libraryUrl: `${host}/sites/handbook/Shared%20Documents`,
      document: {
        folders: [{ id: "01SPECS", name: "Specs", size: 0 }],
        path: `specs/plan--${id}.md`,
        item: { id, name, size: 1, webUrl } as SharePointItem,
      },
      content: { text: "The plan." },
    })
  const plan = document(
    "01PLAN",
    "Plan.docx",
    `${host}/sites/handbook/_layouts/15/Doc.aspx?sourcedoc=%7B${DOC}%7D&file=Plan.docx`,
  )
  const report = document(
    "01REPORT",
    "Report.pdf",
    `${host}/sites/handbook/Shared%20Documents/Specs/Report.pdf`,
  )

  it("gives pages and documents kinds, and links them", () => {
    const rules = page("Rules")
    const home = page(
      "Welcome",
      '<a href="/sites/handbook/SitePages/rules.aspx?web=1">rules</a> <a href="/sites/handbook/Shared Documents/Specs/Plan.docx">plan</a>',
    )
    const { unit, edges } = hydrate([rules, home, plan])
    expect(unit(rules.path)).toMatchObject({ kind: "Page", title: "Rules" })
    expect(unit(plan.path)).toMatchObject({
      kind: "Document",
      title: "Plan.docx",
    })
    expect(edges).toContainEqual({ from: home.path, to: rules.path })
    expect(edges).toContainEqual({ from: home.path, to: plan.path })
  })

  it.each([
    [
      "its id",
      `${host}/:w:/r/sites/handbook/_layouts/15/Doc.aspx?sourcedoc=%7B${DOC.toUpperCase()}%7D`,
      plan,
    ],
    [
      "its folders",
      `${host}/:b:/r/sites/handbook/Shared%20Documents/Specs/Report.pdf?web=1`,
      report,
    ],
    [
      "a library view",
      `${host}/sites/handbook/Shared%20Documents/Forms/AllItems.aspx?id=%2Fsites%2Fhandbook%2FShared%20Documents%2FSpecs%2FReport.pdf&parent=x`,
      report,
    ],
  ])("links a GitHub text that names a file by %s", (_, url, target) => {
    const from = shopIssue({ title: "A change", body: `See ${url}` })
    expect(hydrate([from, plan, report]).edges).toContainEqual({
      from: from.path,
      to: target.path,
    })
  })

  it.each([
    ["a sharing link", `${host}/:w:/s/handbook/EaBcDeF123?e=x`],
    [
      "another tenant",
      "https://other.sharepoint.com/sites/handbook/Shared%20Documents/Specs/Report.pdf",
    ],
    ["the site only", `${host}/sites/handbook`],
  ])("makes no link for %s", (_, url) => {
    const from = shopIssue({ title: "A change", body: `See ${url}` })
    expect(
      hydrate([from, plan, report]).edges.filter(
        (edge) => edge.from === from.path,
      ),
    ).toEqual([])
  })
})
