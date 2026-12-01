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

import { gitSourcePath } from "../../src/domain/workspace-sources/source-file.js"
import { renderSourceFile } from "../../src/domain/workspace-sources/source-file-text.js"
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
 * reads only `<store>` and writes the files of the context repository with
 * the renderers of the product mirrors:
 *
 * - GitHub records → the GitHub issue and pull request mirrors;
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
 * `--view context` writes the context repository (closed pull requests only,
 * as the product mirror). `--view twin` writes only `github/` with the open
 * pull requests too, for the GitHub twin of the arm `tools`.
 *
 *   bun evals/bench/store-to-context.ts --store DIR --out DIR [--view context|twin]
 */

type Json = Record<string, any>

const { values } = parseArgs({
  options: {
    store: { type: "string" },
    out: { type: "string" },
    view: { type: "string", default: "context" },
  },
})
const store = values.store
const out = values.out
const view = values.view
if (!store || !out || (view !== "context" && view !== "twin")) {
  process.stderr.write(
    "Usage: store-to-context.ts --store DIR --out DIR [--view context|twin]\n",
  )
  process.exit(2)
}

const readJson = (path: string): Json =>
  JSON.parse(readFileSync(path, "utf8")) as Json
const list = (path: string): string[] =>
  existsSync(path) ? readdirSync(path).sort() : []
const manifest = readJson(join(store, "manifest.json"))
const sites = manifest.sites as Record<string, string>
const org = String(manifest.org)
const files: Array<{ path: string; content: string }> = []
const counts: Record<string, number> = {}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function hashId(prefix: string, text: string): string {
  return `${prefix}${createHash("sha1").update(text).digest("hex").slice(0, 10).toUpperCase()}`
}

// The keys of the items that the converted mirror holds, for the links.

const jiraIssues: Json[] = []
for (const project of list(join(store, "jira", "issues")))
  for (const name of list(join(store, "jira", "issues", project)))
    jiraIssues.push(readJson(join(store, "jira", "issues", project, name)))
const jiraKeys = new Set(jiraIssues.map((issue) => String(issue.key)))

const pages: Json[] = list(join(store, "confluence", "pages")).map((name) =>
  readJson(join(store, "confluence", "pages", name)),
)
const pageIds = new Set(pages.map((page) => String(page.id)))
const pageByTitle = new Map<string, string>()
for (const page of pages)
  pageByTitle.set(`${page.space.key}/${page.title}`, String(page.id))

type Mail = Json & { ts: string; root: string }
const mailLists = list(join(store, "mail"))
const mails = new Map<string, Mail>()
const threadsByList = new Map<string, Array<{ root: string; mids: string[] }>>()
for (const listName of mailLists) {
  const folder = join(store, "mail", listName)
  const threads: Array<{ root: string; mids: string[] }> = []
  const walk = (node: Json, into: string[]) => {
    into.push(String(node.tid))
    for (const child of node.children ?? []) walk(child, into)
  }
  for (const node of readJson(join(folder, "threads.json")) as unknown as Json[]) {
    const mids: string[] = []
    walk(node, mids)
    threads.push({ root: String(node.tid), mids })
  }
  const used = new Set<string>()
  const loaded = threads
    .flatMap((thread) => thread.mids.map((mid) => ({ mid, root: thread.root })))
    .map(({ mid, root }): Json => ({
      ...readJson(join(folder, "messages", `${mid}.json`)),
      root,
    }))
    .sort((a, b) => Number(a.epoch) - Number(b.epoch) || String(a.id).localeCompare(String(b.id)))
  // A Slack ts is unique in its channel: seconds and a counter.
  for (const mail of loaded) {
    let micro = 0
    let ts = `${mail.epoch}.${String(micro).padStart(6, "0")}`
    while (used.has(ts)) ts = `${mail.epoch}.${String(++micro).padStart(6, "0")}`
    used.add(ts)
    mails.set(String(mail.id), { ...mail, ts } as Mail)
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
  const listName = mailLists.find((name) =>
    existsSync(join(store!, "mail", name, "messages", `${mid}.json`)),
  )
  if (!listName) return null
  return `https://${org}.slack.com/archives/${channelOf(listName).channelId}/p${root.ts.replace(".", "")}`
}

const linearWorkspace = org

/** The vendor links of the store → the forms that the ctxpipe resolver reads. */
function rewrite(text: string | null | undefined): string {
  if (!text) return ""
  let result = text
  if (sites.jira) {
    const jira = new RegExp(
      `${escapeRegExp(sites.jira)}/browse/([A-Z][A-Z0-9]{0,9}-\\d+)(?:[?#][^\\s)\\]>"'|]*)?`,
      "g",
    )
    result = result.replace(jira, (full, key: string) =>
      jiraKeys.has(key)
        ? `https://linear.app/${linearWorkspace}/issue/${key}`
        : full,
    )
  }
  if (sites.confluence) {
    const wiki = new RegExp(
      `${escapeRegExp(sites.confluence)}/[^\\s)\\]>"'|<]+`,
      "g",
    )
    result = result.replace(wiki, (full) => {
      const id = confluencePageOf(full)
      return id
        ? `${sites.confluence}/pages/viewpage.action?pageId=${id}`
        : full
    })
  }
  if (sites.mail) {
    const thread = new RegExp(
      `${escapeRegExp(sites.mail)}/thread/([a-z0-9]+)(?:\\?[^\\s)\\]>"'|]*)?`,
      "g",
    )
    result = result.replace(
      thread,
      (full, mid: string) => permalinkOf(mid) ?? full,
    )
  }
  return result
}

function confluencePageOf(url: string): string | null {
  const rest = url.slice(sites.confluence!.length).replace(/#.*$/, "")
  const byQuery = /[?&]pageId=(\d+)/.exec(rest)?.[1]
  const byPath = /^\/spaces\/[^/]+\/pages\/(\d+)/.exec(rest)?.[1]
  let id = byQuery ?? byPath ?? null
  const display = /^\/display\/([^/?]+)\/([^?]+)/.exec(rest)
  if (!id && display?.[1] && display[2]) {
    const title = decodeURIComponent(display[2].replaceAll("+", " "))
    id = pageByTitle.get(`${display[1]}/${title}`) ?? null
  }
  return id && pageIds.has(id) ? id : null
}

// GitHub

const actor = (user: Json | null): GithubActor => ({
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

const repos = existsSync(join(store, "repos.json"))
  ? (readJson(join(store, "repos.json")) as unknown as Json[])
  : []
for (const owner of list(join(store, "github")))
  for (const repo of list(join(store, "github", owner))) {
    const repository = `${owner}/${repo}`
    const source = gitSourcePath(`https://github.com/${repository}`)
    if (!source) throw new Error(`${repository} gives no git source path`)
    for (const name of list(join(store, "github", owner, repo))) {
      const record = readJson(join(store, "github", owner, repo, name))
      const issue = record.issue as Json
      const pull = record.pull as Json | null
      let file: { path: string; content: string }
      if (pull) {
        if (view === "context" && pull.state === "open") {
          counts["github: open pull request left out"] =
            (counts["github: open pull request left out"] ?? 0) + 1
          continue
        }
        file = renderGithubPullRequest({
          id: Number(pull.id),
          number: Number(issue.number),
          repository,
          url: issue.html_url,
          title: issue.title,
          body: rewrite(issue.body),
          state: issue.state,
          merged: Boolean(pull.merged),
          draft: Boolean(pull.draft),
          author: actor(issue.user),
          base: { ref: pull.base.ref, sha: pull.base.sha ?? "" },
          head: { ref: pull.head.ref, sha: pull.head.sha ?? "" },
          reviewDecision: null,
          labels: issue.labels.map((label: Json) => label.name),
          requestedReviewers: (pull.requested_reviewers ?? []).map(
            (reviewer: Json) => reviewer.login,
          ),
          createdAt: issue.created_at,
          updatedAt: issue.updated_at,
          mergedAt: pull.merged_at,
          files: record.files.map((change: Json) => ({
            path: change.filename,
            status: (FILE_STATUSES.has(change.status)
              ? change.status
              : "modified") as GithubPrFileStatus,
            ...(change.previous_filename
              ? { previousPath: change.previous_filename }
              : {}),
          })),
          reviews: record.reviews.map((review: Json) => ({
            id: Number(review.id),
            author: actor(review.user),
            state: review.state,
            body: rewrite(review.body),
            submittedAt: review.submitted_at,
          })),
          comments: [
            ...record.comments.map((comment: Json) => ({
              id: Number(comment.id),
              kind: "conversation" as const,
              author: actor(comment.user),
              body: rewrite(comment.body),
              createdAt: comment.created_at,
            })),
            ...record.review_comments.map((comment: Json) => ({
              id: Number(comment.id),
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
        counts["github: pull requests"] = (counts["github: pull requests"] ?? 0) + 1
      } else {
        file = renderGithubIssue({
          id: String(issue.id),
          number: Number(issue.number),
          repository,
          url: issue.html_url,
          title: issue.title,
          body: rewrite(issue.body),
          state: issue.state,
          stateReason: issue.state_reason ?? null,
          author: actor(issue.user),
          labels: issue.labels.map((label: Json) => label.name),
          assignees: (issue.assignees ?? []).map((a: Json) => a.login),
          createdAt: issue.created_at,
          updatedAt: issue.updated_at,
          closedAt: issue.closed_at,
          comments: record.comments.map((comment: Json) => ({
            author: actor(comment.user),
            body: rewrite(comment.body),
            createdAt: comment.created_at,
          })),
          commentsTotal: record.comments.length,
          closedBy: record.ctxpipe?.closedBy ?? [],
        })
        counts["github: issues"] = (counts["github: issues"] ?? 0) + 1
      }
      files.push(...stampMirrorFiles([file], source, []))
    }
  }

if (view === "context") {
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
  const epicField = manifest.jira?.epicLinkField as string | null | undefined
  const relationType = (name: string) =>
    /block/i.test(name) ? "blocks" : /duplicat/i.test(name) ? "duplicate" : "related"
  for (const issue of jiraIssues) {
    const fields = issue.fields as Json
    const key = String(issue.key)
    const team = key.split("-")[0] ?? key
    const resolution = fields.resolution?.name as string | undefined
    const canceled = resolution !== undefined && CANCELED.has(resolution)
    const person = (user: Json | null) => ({
      id: user?.name ?? null,
      name: user?.displayName ?? user?.name ?? null,
    })
    const assignee = person(fields.assignee)
    const creator = person(fields.reporter ?? fields.creator)
    const parent =
      fields.parent?.key ?? (epicField ? (fields[epicField] as string | null) : null) ?? null
    const labels = [
      ...fields.labels.map((name: string) => name),
      `Type: ${fields.issuetype?.name}`,
      ...fields.components.map((c: Json) => `Component: ${c.name}`),
      ...fields.fixVersions.map((v: Json) => `Fix version: ${v.name}`),
      ...fields.versions.map((v: Json) => `Affects version: ${v.name}`),
      ...(resolution ? [`Resolution: ${resolution}`] : []),
    ]
    const mirror: LinearIssueForMirror = {
      id: String(issue.id),
      identifier: key,
      title: fields.summary,
      description: rewrite(jiraToMarkdown(fields.description)),
      url: `https://linear.app/${linearWorkspace}/issue/${key}`,
      priorityLabel: fields.priority?.name ?? "No priority",
      state: fields.status?.name ?? null,
      teamId: team,
      teamKey: team,
      teamName: team,
      parent,
      parentId: parent,
      relations: (fields.issuelinks ?? []).flatMap((link: Json) => {
        const other = link.outwardIssue ?? link.inwardIssue
        return other ? [{ type: relationType(link.type?.name ?? ""), identifier: other.key }] : []
      }),
      assignee: assignee.name,
      assigneeId: assignee.id,
      creator: creator.name,
      creatorId: creator.id,
      labels: labels.map((name) => ({ id: name, name })),
      createdAt: new Date(fields.created),
      updatedAt: new Date(fields.updated),
      completedAt:
        resolution && !canceled && fields.resolutiondate ? new Date(fields.resolutiondate) : null,
      canceledAt:
        canceled && fields.resolutiondate ? new Date(fields.resolutiondate) : null,
      comments: (fields.comment?.comments ?? []).map((comment: Json) => ({
        id: String(comment.id),
        body: rewrite(jiraToMarkdown(comment.body)),
        userId: comment.author?.name ?? null,
        userName: comment.author?.displayName ?? comment.author?.name ?? null,
        createdAt: new Date(comment.created),
        updatedAt: new Date(comment.updated ?? comment.created),
      })),
      attachments: (issue.remotelinks ?? []).map((link: Json) => ({
        id: String(link.id),
        title: link.object?.title ?? link.object?.url,
        url: rewrite(link.object?.url),
        sourceType: null,
      })),
    }
    const file = renderLinearIssue(mirror, [], { preserveSourceUrls: true })
    files.push({
      path: file.path.replace(/^linear\//, `linear/teams/${team}/`),
      content: file.content,
    })
    counts["jira: issues"] = (counts["jira: issues"] ?? 0) + 1
  }

  // Confluence → the Confluence mirror

  const tree = pages.map((page) => {
    const parent = (page.ancestors as Json[]).at(-1)?.id as string | undefined
    return {
      id: String(page.id),
      title: String(page.title),
      parentId: parent && pageIds.has(parent) ? parent : null,
    }
  })
  const homepages = new Set(
    list(join(store, "confluence", "spaces")).map(
      (name) => String(readJson(join(store, "confluence", "spaces", name)).homepage?.id),
    ),
  )
  for (const page of pages) {
    const body = String(page.body.storage.value).replace(
      /(href=")([^"]+)(")/g,
      (_m, a: string, url: string, b: string) =>
        `${a}${rewrite(url.replaceAll("&amp;", "&")).replaceAll("&", "&amp;")}${b}`,
    )
    files.push(
      toConfluenceMarkdownFile({
        spaceKey: page.space.key,
        pageId: String(page.id),
        title: page.title,
        bodyStorage: body,
        pages: tree,
        selectedIds: pageIds,
        pathRootSkipPageIds: homepages,
      }),
    )
    counts["confluence: pages"] = (counts["confluence: pages"] ?? 0) + 1
  }

  // Mail → the Slack mirror

  const senderName = (from: string) =>
    (/^\s*"?([^"<]+?)"?\s*</.exec(from)?.[1] ?? from).trim()
  /** The text of a message without the quoted text of its reply, escaped as Slack text. */
  const slackText = (body: string) => {
    const lines = body.replace(/\r\n?/g, "\n").split("\n")
    const kept: string[] = []
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ""
      if (line.startsWith(">")) continue
      const next = lines.slice(index + 1).find((l) => l.trim() !== "") ?? ""
      if (/wrote:\s*$/.test(line) && next.startsWith(">")) {
        if (/^On\s/.test(kept.at(-1) ?? "") && !/^On\s.*wrote:/.test(line)) kept.pop()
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
      const messages = thread.mids
        .map((mid) => mails.get(mid))
        .filter((mail): mail is Mail => mail !== undefined)
        .sort((a, b) => a.ts.localeCompare(b.ts))
      const root = mails.get(thread.root)
      if (!root || messages.length === 0) continue
      files.push(
        toSlackThreadMarkdownFile({
          ...channel,
          threadTs: root.ts,
          permalink: permalinkOf(thread.root),
          messages: messages.map((mail) => ({
            ts: mail.ts,
            userId: hashId("U", senderName(String(mail.from)).toLowerCase()),
            userDisplay: senderName(String(mail.from)),
            text: `${mail.id === thread.root ? `*${slackText(String(mail.subject))}*\n\n` : ""}${slackText(rewrite(String(mail.body)))}`,
          })),
        }),
      )
      counts["mail: threads"] = (counts["mail: threads"] ?? 0) + 1
    }
  }

  // The frame of the context repository

  for (const repo of repos) {
    const path = gitSourcePath(repo.url)
    if (!path) continue
    files.push({
      path,
      content: renderSourceFile(
        {
          path,
          provider: "git",
          connectionId: null,
          scope: { url: repo.url, commit: repo.commit },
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
}

const managed =
  view === "context"
    ? ["github", "linear", "confluence", "slack", "sources", ".ctxpipe", "README.md"]
    : ["github"]
for (const path of managed) rmSync(join(out, path), { recursive: true, force: true })
for (const file of files) {
  const target = join(out, file.path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, file.content)
}
process.stdout.write(`${JSON.stringify({ view, files: files.length, counts })}\n`)
