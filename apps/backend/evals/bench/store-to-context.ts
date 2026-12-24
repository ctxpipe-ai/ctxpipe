import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { parseArgs } from "node:util"

import { renderSourceFile } from "../../src/domain/workspace-sources/source-file-text.js"
import { gitSourcePath } from "../../src/domain/workspace-sources/source-file.js"
import { stampMirrorFiles } from "../../src/domain/workspace-sources/stamp-sources.js"
import { workspaceFormatFile } from "../../src/domain/workspaces/workspace-format.js"
import { toConfluenceMarkdownFile } from "../../src/services/confluence/converter.js"
import type { GithubActor } from "../../src/services/github/github-mirror.js"
import { renderGithubIssue } from "../../src/services/github/issue-mirror/converter.js"
import { renderGithubPullRequest } from "../../src/services/github/pull-request-mirror/converter.js"
import type { GithubPrFileStatus } from "../../src/services/github/pull-request-mirror/types.js"
import {
  type LinearIssueForMirror,
  renderLinearIssue,
} from "../../src/services/linear/converter.js"
import {
  toSlackChannelIndexFile,
  toSlackThreadMarkdownFile,
} from "../../src/services/slack/converter.js"
import { jiraToMarkdown } from "./jira-markup.js"

/*
 * The converters of an OrgBench store into the ctxpipe mirror shapes
 * (ADR-075, revision 2026-12-02; README.md, "The vendor-JSON store"). It
 * reads only `<store>` and writes the context repository with the renderers
 * of the product mirrors:
 *
 * - GitHub records → the GitHub issue and pull request mirrors (closed pull
 *   requests only, as the product mirror);
 * - Jira issues → the Linear mirror (`linear/teams/<KEY>/issues/…`), with
 *   the body in Markdown;
 * - Confluence pages → the Confluence mirror (`confluence/<SPACE>/…`);
 * - mail threads → the Slack mirror (one channel for each list, one thread
 *   for each mail thread, the quoted text of a reply left out).
 *
 * Links between the sources become the forms that the ctxpipe link resolver
 * reads: a Linear URL for a Jira issue, a Confluence `pageId` URL, and a
 * Slack permalink for a mail thread. The store keeps the vendor forms.
 *
 * `--refs FILE` also writes the context path of each store record, keyed
 * by its store ref (`jira:KEY`, `confluence:PAGEID`, `github:OWNER/REPO#N`,
 * `mail:LIST/MID`): the gold of a task names records by these paths.
 *
 *   bun evals/bench/store-to-context.ts --store DIR --out DIR [--refs FILE]
 */

// The store shapes (README.md, "The required fields"): only the fields
// that the converters read.

type Manifest = {
  org: string
  about: string
  snapshotT: string
  sites: { github?: string; jira?: string; confluence?: string; mail?: string }
}
/** `gitlab`: the clone URL of a repository that is on gitlab.com, not on GitHub. */
type RepoPin = {
  fullName: string
  url: string
  commit: string
  gitlab?: string
}
type StoreUser = { login: string; type: "User" | "Bot" } | null
type GithubRecord = {
  issue: {
    id: number
    number: number
    title: string
    body: string | null
    state: "open" | "closed"
    state_reason: string | null
    user: StoreUser
    labels: Array<{ name: string }>
    assignees: Array<{ login: string }>
    created_at: string
    updated_at: string
    closed_at: string | null
    html_url: string
  }
  pull: {
    id: number
    state: "open" | "closed"
    merged: boolean
    merged_at: string | null
    draft: boolean
    base: { ref: string; sha: string | null }
    head: { ref: string; sha: string | null }
    requested_reviewers: Array<{ login: string }>
  } | null
  comments: Array<{
    id: number
    html_url: string
    user: StoreUser
    body: string
    created_at: string
  }>
  reviews: Array<{
    id: number
    html_url: string
    user: StoreUser
    state: string
    body: string
    submitted_at: string | null
  }>
  review_comments: Array<{
    id: number
    html_url: string
    user: StoreUser
    body: string
    created_at: string
    path: string
    line: number | null
    original_line: number | null
  }>
  files: Array<{
    filename: string
    status: string
    previous_filename: string | null
  }>
  ctxpipe?: { closedBy?: string[] }
}
type JiraUser = { name?: string; displayName?: string } | null
type JiraIssue = {
  id: string
  key: string
  fields: {
    summary: string
    description: string | null
    issuetype: { name: string } | null
    status: { name: string } | null
    resolution: { name: string } | null
    priority: { name: string } | null
    components: Array<{ name: string }>
    fixVersions: Array<{ name: string }>
    versions: Array<{ name: string }>
    labels: string[]
    reporter: JiraUser
    creator?: JiraUser
    assignee: JiraUser
    created: string
    updated: string
    resolutiondate: string | null
    parent?: { key: string } | null
    issuelinks: Array<{
      type?: { name: string }
      outwardIssue?: { key: string }
      inwardIssue?: { key: string }
    }>
    comment: {
      comments: Array<{
        id: string
        author: JiraUser
        body: string
        created: string
        updated?: string
      }>
    }
    [custom: string]: unknown
  }
  remotelinks?: Array<{
    id: number | string
    object?: { url?: string; title?: string }
  }>
}
type ConfluencePage = {
  id: string
  title: string
  space: { key: string }
  ancestors: Array<{ id: string }>
  body: { storage: { value: string } }
}
type ConfluenceSpace = { homepage?: { id: string } }
type PonyMessage = {
  id: string
  epoch: number
  from: string
  subject: string
  body: string
}
type ThreadNode = { tid: string; children?: ThreadNode[] }

const { values } = parseArgs({
  options: {
    store: { type: "string" },
    out: { type: "string" },
    refs: { type: "string" },
  },
})
if (!values.store || !values.out) {
  process.stderr.write(
    "Usage: store-to-context.ts --store DIR --out DIR [--refs FILE]\n",
  )
  process.exit(2)
}
const store: string = values.store
const out: string = values.out

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T
}
const list = (path: string): string[] =>
  existsSync(path) ? readdirSync(path).sort() : []
const manifest = readJson<Manifest>(join(store, "manifest.json"))
const sites = manifest.sites
const org = manifest.org
const files: Array<{ path: string; content: string }> = []
const counts: Record<string, number> = {}
const count = (name: string) => {
  counts[name] = (counts[name] ?? 0) + 1
}
/** The store ref of each converted record → its path in the context repo. */
const refs: Record<string, string> = {}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
/** The pattern of a site base that also matches its `http://` form. */
const sitePattern = (base: string) =>
  escapeRegExp(base).replace(/^https/, "https?")

function hashId(prefix: string, text: string): string {
  return `${prefix}${createHash("sha1").update(text).digest("hex").slice(0, 10).toUpperCase()}`
}

// The keys of the items that the converted mirror holds, for the links.

const jiraIssues: JiraIssue[] = []
for (const project of list(join(store, "jira", "issues")))
  for (const name of list(join(store, "jira", "issues", project)))
    jiraIssues.push(
      readJson<JiraIssue>(join(store, "jira", "issues", project, name)),
    )
const jiraKeys = new Set(jiraIssues.map((issue) => issue.key))

const pages = list(join(store, "confluence", "pages")).map((name) =>
  readJson<ConfluencePage>(join(store, "confluence", "pages", name)),
)
const pageIds = new Set(pages.map((page) => page.id))
// A display URL names its page by the title in any letter case, as
// Confluence finds it.
const pageByTitle = new Map(
  pages.map((page) => [
    `${page.space.key}/${page.title.toLowerCase()}`,
    page.id,
  ]),
)

type Mail = PonyMessage & { ts: string; root: string; list: string }
const mailLists = list(join(store, "mail"))
const mails = new Map<string, Mail>()
const threadsByList = new Map<string, Array<{ root: string; mids: string[] }>>()
for (const listName of mailLists) {
  const folder = join(store, "mail", listName)
  const threads: Array<{ root: string; mids: string[] }> = []
  const walk = (node: ThreadNode, into: string[]) => {
    into.push(node.tid)
    for (const child of node.children ?? []) walk(child, into)
  }
  for (const node of readJson<ThreadNode[]>(join(folder, "threads.json"))) {
    const mids: string[] = []
    walk(node, mids)
    threads.push({ root: node.tid, mids })
  }
  const loaded = threads
    .flatMap((thread) => thread.mids.map((mid) => ({ mid, root: thread.root })))
    .map(({ mid, root }) => ({
      ...readJson<PonyMessage>(join(folder, "messages", `${mid}.json`)),
      root,
    }))
    .sort((a, b) => a.epoch - b.epoch || a.id.localeCompare(b.id))
  // A Slack ts is unique in its channel: the seconds and a counter.
  const used = new Set<string>()
  for (const mail of loaded) {
    let micro = 0
    let ts = `${mail.epoch}.000000`
    while (used.has(ts))
      ts = `${mail.epoch}.${String(++micro).padStart(6, "0")}`
    used.add(ts)
    mails.set(mail.id, { ...mail, ts, list: listName })
  }
  threadsByList.set(listName, threads)
}

function channelOf(listName: string) {
  const name = listName.split("@")[0] ?? listName
  const project = (listName.split("@")[1] ?? "").split(".")[0] ?? ""
  return {
    channelId: hashId("C", listName),
    channelName: `${project}-${name}`,
    isPrivate: false,
  }
}

function permalinkOf(mid: string): string | null {
  const mail = mails.get(mid)
  const root = mail ? mails.get(mail.root) : undefined
  if (!mail || !root) return null
  return `https://${org}.slack.com/archives/${channelOf(mail.list).channelId}/p${root.ts.replace(".", "")}`
}

function confluencePageOf(base: string, url: string): string | null {
  const rest = url.slice(base.length).replace(/#.*$/, "")
  const byQuery = /[?&]pageId=(\d+)/.exec(rest)?.[1]
  const byPath = /^\/spaces\/[^/]+\/pages\/(\d+)/.exec(rest)?.[1]
  let id = byQuery ?? byPath ?? null
  const display = /^\/display\/([^/?]+)\/([^?]+)/.exec(rest)
  if (!id && display?.[1] && display[2]) {
    const title = decodeURIComponent(display[2].replaceAll("+", " "))
    id = pageByTitle.get(`${display[1]}/${title.toLowerCase()}`) ?? null
  }
  return id && pageIds.has(id) ? id : null
}

/** The vendor links of the store → the forms that the ctxpipe resolver reads. */
function rewrite(text: string | null | undefined): string {
  if (!text) return ""
  let result = text
  const { jira, confluence, mail } = sites
  if (jira) {
    const browse = new RegExp(
      `${sitePattern(jira)}/browse/([A-Z][A-Z0-9]{0,9}-\\d+)(?:[?#][^\\s)\\]>"'|]*)?`,
      "g",
    )
    result = result.replace(browse, (full, key: string) =>
      jiraKeys.has(key) ? `https://linear.app/${org}/issue/${key}` : full,
    )
  }
  if (confluence) {
    const wiki = new RegExp(`${sitePattern(confluence)}/[^\\s)\\]>"'|<]+`, "g")
    result = result.replace(wiki, (full) => {
      const id = confluencePageOf(confluence, full.replace(/^http:/, "https:"))
      return id ? `${confluence}/pages/viewpage.action?pageId=${id}` : full
    })
  }
  if (mail) {
    const thread = new RegExp(
      `${sitePattern(mail)}/thread/([a-z0-9]+)(?:\\?[^\\s)\\]>"'|]*)?`,
      "g",
    )
    result = result.replace(
      thread,
      (full, mid: string) => permalinkOf(mid) ?? full,
    )
  }
  return result
}

// GitHub → the GitHub mirrors

const actor = (user: StoreUser): GithubActor => ({
  login: user?.login ?? "ghost",
  type: user?.type === "Bot" ? "bot" : "human",
})
const FILE_STATUSES = new Set<string>([
  "added",
  "modified",
  "removed",
  "renamed",
  "copied",
  "changed",
])

// The git URL of each repository: its clone URL, so that the product indexes
// and names the repository where its code is (gitlab.com for the GitLab twin).
const repos = existsSync(join(store, "repos.json"))
  ? readJson<RepoPin[]>(join(store, "repos.json"))
  : []
const gitUrl = (repo: RepoPin) => repo.gitlab ?? repo.url
const gitUrls = new Map(repos.map((repo) => [repo.fullName, gitUrl(repo)]))

for (const owner of list(join(store, "github")))
  for (const repo of list(join(store, "github", owner))) {
    const repository = `${owner}/${repo}`
    const source = gitSourcePath(
      gitUrls.get(repository) ?? `https://github.com/${repository}`,
    )
    if (!source) throw new Error(`${repository} gives no git source path`)
    for (const name of list(join(store, "github", owner, repo))) {
      const { issue, pull, ...record } = readJson<GithubRecord>(
        join(store, "github", owner, repo, name),
      )
      let file: { path: string; content: string }
      if (pull) {
        if (pull.state === "open") {
          count("github: open pull request left out")
          continue
        }
        file = renderGithubPullRequest({
          id: pull.id,
          number: issue.number,
          repository,
          url: issue.html_url,
          title: issue.title,
          body: rewrite(issue.body),
          state: issue.state,
          merged: pull.merged,
          draft: pull.draft,
          author: actor(issue.user),
          base: { ref: pull.base.ref, sha: pull.base.sha ?? "" },
          head: { ref: pull.head.ref, sha: pull.head.sha ?? "" },
          reviewDecision: null,
          labels: issue.labels.map((label) => label.name),
          requestedReviewers: pull.requested_reviewers.map(
            (reviewer) => reviewer.login,
          ),
          createdAt: issue.created_at,
          updatedAt: issue.updated_at,
          mergedAt: pull.merged_at,
          files: record.files.map((change) => ({
            path: change.filename,
            status: (FILE_STATUSES.has(change.status)
              ? change.status
              : "modified") as GithubPrFileStatus,
            ...(change.previous_filename
              ? { previousPath: change.previous_filename }
              : {}),
          })),
          reviews: record.reviews.map((review) => ({
            id: review.id,
            url: review.html_url,
            author: actor(review.user),
            state: review.state,
            body: rewrite(review.body),
            submittedAt: review.submitted_at,
          })),
          comments: [
            ...record.comments.map((comment) => ({
              id: comment.id,
              url: comment.html_url,
              kind: "conversation" as const,
              author: actor(comment.user),
              body: rewrite(comment.body),
              createdAt: comment.created_at,
            })),
            ...record.review_comments.map((comment) => ({
              id: comment.id,
              url: comment.html_url,
              kind: "review" as const,
              author: actor(comment.user),
              body: rewrite(comment.body),
              createdAt: comment.created_at,
              path: comment.path,
              line: comment.line ?? comment.original_line ?? null,
            })),
          ].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
          requiredChecks: [],
        })
        count("github: pull requests")
      } else {
        file = renderGithubIssue({
          id: String(issue.id),
          number: issue.number,
          repository,
          url: issue.html_url,
          title: issue.title,
          body: rewrite(issue.body),
          state: issue.state,
          stateReason: issue.state_reason,
          author: actor(issue.user),
          labels: issue.labels.map((label) => label.name),
          assignees: issue.assignees.map((assignee) => assignee.login),
          createdAt: issue.created_at,
          updatedAt: issue.updated_at,
          closedAt: issue.closed_at,
          comments: record.comments.map((comment) => ({
            author: actor(comment.user),
            body: rewrite(comment.body),
            createdAt: comment.created_at,
          })),
          commentsTotal: record.comments.length,
          closedBy: record.ctxpipe?.closedBy ?? [],
        })
        count("github: issues")
      }
      const [stamped] = stampMirrorFiles([file], source, [])
      if (!stamped)
        throw new Error(`no mirror file for ${repository}#${issue.number}`)
      files.push(stamped)
      refs[`github:${repository}#${issue.number}`] = stamped.path
    }
  }

// Jira → the Linear mirror

const CANCELED = new Set([
  "Won't Fix",
  "Won't Do",
  "Invalid",
  "Duplicate",
  "Not A Problem",
  "Cannot Reproduce",
  "Incomplete",
  "Abandoned",
  "Not A Bug",
])
// The epic fields have an id of their own in each Jira site: the store spec
// (v2) names them by name in jira/fields.json, which a store with Jira must
// hold.
const fieldIds = new Map(
  (existsSync(join(store, "jira"))
    ? readJson<Array<{ id: string; name: string }>>(
        join(store, "jira", "fields.json"),
      )
    : []
  ).map((field) => [field.name, field.id]),
)
const epicField = fieldIds.get("Epic Link") ?? null
/** An epic under an epic: the inward side of a `Hierarchy` link ("is child of"). */
const HIERARCHY = "Hierarchy"
const relationType = (name: string) =>
  /block/i.test(name)
    ? "blocks"
    : /duplicat/i.test(name)
      ? "duplicate"
      : "related"
const person = (user: JiraUser | undefined) => ({
  id: user?.name ?? null,
  name: user?.displayName ?? user?.name ?? null,
})
for (const issue of jiraIssues) {
  const { fields, key } = issue
  const team = key.split("-")[0] ?? key
  const resolution = fields.resolution?.name
  const canceled = resolution !== undefined && CANCELED.has(resolution)
  const assignee = person(fields.assignee)
  const creator = person(fields.reporter ?? fields.creator)
  const epic = epicField ? fields[epicField] : null
  const parent =
    fields.parent?.key ??
    (typeof epic === "string" ? epic : null) ??
    fields.issuelinks.find(
      (link) => link.type?.name === HIERARCHY && link.inwardIssue,
    )?.inwardIssue?.key ??
    null
  const labels = [
    ...fields.labels,
    ...(fields.issuetype ? [`Type: ${fields.issuetype.name}`] : []),
    ...fields.components.map((c) => `Component: ${c.name}`),
    ...fields.fixVersions.map((v) => `Fix version: ${v.name}`),
    ...fields.versions.map((v) => `Affects version: ${v.name}`),
    ...(resolution ? [`Resolution: ${resolution}`] : []),
  ]
  const resolvedAt = fields.resolutiondate
    ? new Date(fields.resolutiondate)
    : null
  const mirror: LinearIssueForMirror = {
    id: issue.id,
    identifier: key,
    title: fields.summary,
    description: rewrite(jiraToMarkdown(fields.description)),
    url: `https://linear.app/${org}/issue/${key}`,
    priorityLabel: fields.priority?.name ?? "No priority",
    state: fields.status?.name ?? null,
    teamId: team,
    teamKey: team,
    teamName: team,
    parent,
    parentId: parent,
    // A Linear relation belongs to one side, as a Jira outward link: the
    // other issue holds the inward side.
    relations: fields.issuelinks.flatMap((link) =>
      link.outwardIssue && link.type?.name !== HIERARCHY
        ? [
            {
              type: relationType(link.type?.name ?? ""),
              identifier: link.outwardIssue.key,
            },
          ]
        : [],
    ),
    assignee: assignee.name,
    assigneeId: assignee.id,
    creator: creator.name,
    creatorId: creator.id,
    labels: labels.map((name) => ({ id: name, name })),
    createdAt: new Date(fields.created),
    updatedAt: new Date(fields.updated),
    completedAt: resolution && !canceled ? resolvedAt : null,
    canceledAt: canceled ? resolvedAt : null,
    comments: fields.comment.comments.map((comment) => ({
      id: comment.id,
      body: rewrite(jiraToMarkdown(comment.body)),
      userId: comment.author?.name ?? null,
      userName: comment.author?.displayName ?? comment.author?.name ?? null,
      createdAt: new Date(comment.created),
      updatedAt: new Date(comment.updated ?? comment.created),
    })),
    attachments: (issue.remotelinks ?? []).flatMap((link) =>
      link.object?.url
        ? [
            {
              id: String(link.id),
              title: link.object.title ?? link.object.url,
              url: rewrite(link.object.url),
              sourceType: null,
            },
          ]
        : [],
    ),
  }
  const file = renderLinearIssue(mirror, [], { preserveSourceUrls: true })
  const path = file.path.replace(/^linear\//, `linear/teams/${team}/`)
  files.push({ path, content: file.content })
  refs[`jira:${key}`] = path
  count("jira: issues")
}

// Confluence → the Confluence mirror

const tree = pages.map((page) => {
  const parent = page.ancestors.at(-1)?.id
  return {
    id: page.id,
    title: page.title,
    parentId: parent && pageIds.has(parent) ? parent : null,
  }
})
const homepages = new Set(
  list(join(store, "confluence", "spaces")).flatMap((name) => {
    const id = readJson<ConfluenceSpace>(
      join(store, "confluence", "spaces", name),
    ).homepage?.id
    return id ? [id] : []
  }),
)
for (const page of pages) {
  const body = page.body.storage.value.replace(
    /(href=")([^"]+)(")/g,
    (_m, open: string, url: string, close: string) =>
      `${open}${rewrite(url.replaceAll("&amp;", "&")).replaceAll("&", "&amp;")}${close}`,
  )
  const file = toConfluenceMarkdownFile({
    spaceKey: page.space.key,
    pageId: page.id,
    title: page.title,
    bodyStorage: body,
    pages: tree,
    selectedIds: pageIds,
    pathRootSkipPageIds: homepages,
  })
  files.push(file)
  refs[`confluence:${page.id}`] = file.path
  count("confluence: pages")
}

// Mail → the Slack mirror

const senderName = (from: string) =>
  (/^\s*"?([^"<]+?)"?\s*</.exec(from)?.[1] ?? from).trim()
/** The text of a message without the quoted text of its reply, escaped as Slack text. */
function slackText(body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n")
  const kept: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    if (line.startsWith(">")) continue
    const next = lines.slice(index + 1).find((l) => l.trim() !== "") ?? ""
    if (/wrote:\s*$/.test(line) && next.startsWith(">")) {
      // "On <date>, <name>" can be the line before "wrote:".
      if (/^On\s/.test(kept.at(-1) ?? "") && !/^On\s/.test(line)) kept.pop()
      continue
    }
    kept.push(line)
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
}
for (const listName of mailLists) {
  const channel = channelOf(listName)
  files.push(
    toSlackChannelIndexFile({
      ...channel,
      purpose: `The mailing list ${listName}, as a channel. Each mail thread is a thread.`,
    }),
  )
  for (const thread of threadsByList.get(listName) ?? []) {
    const root = mails.get(thread.root)
    const messages = thread.mids
      .flatMap((mid) => mails.get(mid) ?? [])
      .sort((a, b) => a.ts.localeCompare(b.ts))
    if (!root || messages.length === 0) continue
    const file = toSlackThreadMarkdownFile({
      ...channel,
      threadTs: root.ts,
      permalink: permalinkOf(thread.root),
      messages: messages.map((mail) => ({
        ts: mail.ts,
        userId: hashId("U", senderName(mail.from).toLowerCase()),
        userDisplay: senderName(mail.from),
        text: `${mail.id === thread.root ? `*${slackText(mail.subject)}*\n\n` : ""}${slackText(rewrite(mail.body))}`,
      })),
    })
    files.push(file)
    // Each message of a thread is a ref of the thread file.
    for (const mid of thread.mids) refs[`mail:${listName}/${mid}`] = file.path
    count("mail: threads")
  }
}

// The frame of the context repository

for (const repo of repos) {
  const path = gitSourcePath(gitUrl(repo))
  if (!path) continue
  files.push({
    path,
    content: renderSourceFile(
      {
        path,
        provider: "git",
        connectionId: null,
        scope: { url: gitUrl(repo), commit: repo.commit },
      },
      `The public repository ${repo.fullName} at ${repo.commit}, its last commit up to ${manifest.snapshotT}.\n`,
    ),
  })
}
files.push(workspaceFormatFile())
files.push({
  path: "README.md",
  content: `# OrgBench ${org} twin\n\nThe frozen knowledge of ${manifest.about} at ${manifest.snapshotT}, converted from its vendor-JSON store into the ctxpipe mirror shapes: the GitHub pull requests and issues, the Jira issues in the Linear mirror shape, the Confluence pages, and the mailing-list threads in the Slack mirror shape. Its public repositories are pinned sources.\n`,
})

for (const path of [
  "github",
  "linear",
  "confluence",
  "slack",
  "sources",
  ".ctxpipe",
  "README.md",
])
  rmSync(join(out, path), { recursive: true, force: true })
for (const file of files) {
  const target = join(out, file.path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, file.content)
}
if (values.refs)
  writeFileSync(values.refs, `${JSON.stringify(refs, null, 1)}\n`)
process.stdout.write(`${JSON.stringify({ files: files.length, counts })}\n`)
