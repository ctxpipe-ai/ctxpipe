import { fromMarkdown } from "mdast-util-from-markdown"

import { asStringArray } from "../domain/codeIngestion/connectorFrontmatter.js"
import { connectorMirrorRoot } from "../domain/codeIngestion/connectorMirrorPaths.js"
import {
  confluencePageDedupKey,
  extractUrls,
  githubIssueOrPullDedupKey,
  bitbucketPullRequestDedupKey,
  bitbucketPullRequestKey,
  gitlabItemDedupKey,
  gitlabItemKey,
  issueDedupKey,
  LINEAR_ID_KEY_PREFIX,
  linearIdDedupKey,
  linearWorkspaceOfUrl,
  normalizeLinearIdentifier,
  parseConfluencePageUrl,
  parseLinearEntityUrl,
  parseLinearIssueUrl,
  parseSlackPermalink,
  threadDedupKey,
  withoutUrls,
} from "../domain/codeIngestion/referenceResolver.js"
import { resolveHydrateLink } from "../domain/workspaces/hydrate.js"
import {
  confluencePageIdOfPath,
  githubBlobOf,
  bitbucketMirrorRepository,
  gitlabMirrorProject,
  mirrorUnitKeys,
  parseNotionPageUrl,
} from "../domain/workspaces/mirror-units.js"
import {
  changeTargetOf,
  mergedPullRequest,
  sourceRepositoriesOf,
} from "../domain/workspaces/pull-request-changes.js"
import { closingPullRequests } from "../domain/workspaces/source-time.js"

/**
 * The reference keys of one file (ADR-066 decision 5, CTX-1400). Some links
 * name their target by a key, not by a path: a Linear identifier, a provider
 * URL, or the repository and the folder of a changed file of a pull request.
 * The file that is the target states its own keys (`keys`), and the file
 * that links states the keys that it names (`links`). Both come from the
 * text of one file. The read finds the documents of a key, so the rows of a
 * file do not depend on other files.
 *
 * The key functions of this module make both sides, so a link and a key
 * cannot differ.
 */
export type FileReferences = {
  /** The keys that name this file. */
  keys: string[]
  /** The relations of this file to a key. */
  links: ReferenceLink[]
}

/** One relation of a file to a reference key. */
type ReferenceLink = {
  key: string
  predicate: "LINKS_TO" | "CHANGED" | "MENTIONS" | "PART_OF" | "HAS_LABEL"
  /** 1, except for a `MENTIONS` link: the confidence of its rule. */
  confidence: number
  /** An ISO time, or null. */
  validFrom: string | null
  /**
   * The text of the body that names the key, so that the relation records
   * the chunk that states it. Empty for a key from the front matter.
   */
  text: string
}

/** The key of a Linear issue identifier, for example `iss:linear:CTX-12`. */
function linearIssueKey(identifier: string): string | null {
  const normalized = normalizeLinearIdentifier(identifier)
  return normalized ? issueDedupKey(normalized) : null
}

/**
 * The keys that a URL names. A Linear URL key holds the Linear workspace of
 * the URL, so that a URL of another Linear workspace names nothing of this
 * Workspace. An unknown URL gives no key.
 */
export function referenceKeysOfUrl(url: string): string[] {
  const keys: string[] = []
  const linearWorkspace = linearWorkspaceOfUrl(url)
  if (linearWorkspace) {
    const issue = parseLinearIssueUrl(url)
    const entity = parseLinearEntityUrl(url)
    for (const key of [issue && issueDedupKey(issue), entity])
      if (key) keys.push(`${key}@${linearWorkspace}`)
  }
  const page = parseConfluencePageUrl(url)
  if (page) keys.push(confluencePageDedupKey(page.pageId))
  const thread = parseSlackPermalink(url)
  if (thread) keys.push(threadDedupKey(thread.channelId, thread.ts))
  const notion = parseNotionPageUrl(url)
  if (notion) keys.push(notion)
  const github = githubIssueOrPullDedupKey(url)
  if (github) keys.push(github)
  const gitlab = gitlabItemDedupKey(url)
  if (gitlab) keys.push(gitlab)
  const bitbucket = bitbucketPullRequestDedupKey(url)
  if (bitbucket) keys.push(bitbucket)
  return keys
}

/**
 * The links of a Linear issue file to the Linear entities that its front
 * matter names by id (ADR-033, revision 2026-11-26): `PART_OF` its parent
 * issue, its project and its team, and `HAS_LABEL` each label of `labelIds`
 * (all labels). The file of each entity states the same key
 * (`mirrorUnitKeys`).
 */
function linearIssueIdLinks(
  path: string,
  attributes: Record<string, unknown>,
): ReferenceLink[] {
  if (!path.startsWith("linear/") || attributes.type !== "issue") return []
  const links = (predicate: "PART_OF" | "HAS_LABEL", ids: unknown[]) =>
    ids.flatMap((id) => {
      const key = linearIdDedupKey(id)
      return key
        ? [{ key, predicate, confidence: 1, validFrom: null, text: "" }]
        : []
    })
  return [
    ...links("PART_OF", [
      attributes.parentId,
      attributes.projectId,
      attributes.teamId,
    ]),
    ...links("HAS_LABEL", asStringArray(attributes.labelIds)),
  ]
}

/**
 * The key by which a `CHANGED` claim names a repository (`root` null) or a
 * package root of it (`""` is the repository top).
 */
function changedKey(repositoryUrl: string, root: string | null): string {
  return root === null
    ? `changed:${repositoryUrl}`
    : `changed:${repositoryUrl}#${root}`
}

/**
 * The keys of each package root below the repository top that can hold
 * `file`: each folder that holds it. A file cannot see which roots exist,
 * so it names all of them (ADR-066 decision 5).
 */
function folderKeysOf(repositoryUrl: string, file: string): string[] {
  const folders = file.split("/").slice(0, -1)
  return folders.map((_, depth) =>
    changedKey(repositoryUrl, folders.slice(0, depth + 1).join("/")),
  )
}

/** The HTTP methods of an operation, as a regular expression group. */
const HTTP_METHODS = "GET|PUT|POST|PATCH|DELETE|HEAD|OPTIONS"

/** The key of a name of a knowledge unit: lowercase, with single spaces. */
const nameKey = (name: string) =>
  `name:${name.trim().replace(/\s+/g, " ").toLowerCase()}`

/** An HTTP path with each parameter (`{name}`) as `{}` and no end slash. */
const operationPath = (path: string) =>
  path.replace(/\{[^}]*\}/g, "{}").replace(/\/+$/, "") || "/"

const operationKey = (method: string, path: string) =>
  `op:${method.toUpperCase()} ${operationPath(path)}`

const operationPathKey = (path: string) => `oppath:${operationPath(path)}`

/**
 * The keys by which an issue can mention a knowledge unit: its name; for
 * an operation, its method and path; for a backend or a frontend package,
 * its last parts in words. The keys of its package root are
 * the `CHANGED` keys. A connector mirror file is not a knowledge unit.
 */
function mentionTargetKeys(
  path: string,
  kind: string | null,
  attributes: Record<string, unknown>,
): string[] {
  // The kinds of code knowledge that the ingest skills write (CTX-1502).
  const kinds = [
    "Service",
    "App",
    "Library",
    "API",
    "Operation",
    "Database",
    "Infrastructure",
    "Repository",
  ]
  if (connectorMirrorRoot(path) !== null || !kinds.includes(kind ?? ""))
    return []
  const name = typeof attributes.name === "string" ? attributes.name : ""
  if (!name.trim()) return []
  const operation =
    kind === "Operation"
      ? new RegExp(`^(${HTTP_METHODS}) (\\/\\S*)$`).exec(name)
      : null
  if (operation?.[1] && operation[2])
    return [
      nameKey(name),
      operationKey(operation[1], operation[2]),
      operationPathKey(operation[2]),
    ]
  // An issue names a backend or a frontend package in words: "the
  // notifications backend" is `@backstage/plugin-notifications-backend`
  // (CTX-1579). Thus such a package also has the key of its last two and
  // three parts.
  const parts = name.replace(/^@[^/]+\//, "").split("-")
  const aliases = /^(?:backend|frontend)$/i.test(parts.at(-1) ?? "")
    ? [2, 3]
        .filter((size) => parts.length >= size)
        .map((size) => nameKey(parts.slice(-size).join(" ")))
    : []
  return [nameKey(name), ...aliases]
}

/** The text with each fenced code block made empty. */
const withoutFences = (text: string) =>
  text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, " ")

/** A node of a Markdown text (mdast). */
export type MarkdownNode = {
  type: string
  value?: unknown
  url?: unknown
  identifier?: unknown
  children?: MarkdownNode[]
}

/**
 * A function that gives the destination of a link node of `tree`, also of a
 * link by reference (`[text][id]`), and undefined for each other node.
 */
export function linkDestinations(
  tree: MarkdownNode,
): (node: MarkdownNode) => string | undefined {
  const definitions = new Map<unknown, string>()
  const visit = (node: MarkdownNode) => {
    // The first definition of an identifier counts.
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, String(node.url ?? ""))
    for (const child of node.children ?? []) visit(child)
  }
  visit(tree)
  return (node) => {
    if (node.type === "link") return String(node.url ?? "")
    return node.type === "linkReference"
      ? definitions.get(node.identifier)
      : undefined
  }
}

/**
 * The prose of a Markdown text: each text node, with no code, no HTML and no
 * URL. The text in a link is the label of its destination, so it is apart,
 * in `labels`.
 */
function proseOf(text: string): {
  prose: string
  labels: { label: string; destination: string }[]
} {
  const tree: MarkdownNode = fromMarkdown(text)
  const destinationOf = linkDestinations(tree)
  const labels: { label: string; destination: string }[] = []
  const textOf = (node: MarkdownNode): string => {
    if (node.type === "text") return withoutUrls(String(node.value ?? ""))
    const inner = (node.children ?? []).map(textOf).join("\n")
    const destination = destinationOf(node)
    if (destination === undefined) return inner
    labels.push({ label: inner, destination })
    return ""
  }
  return { prose: textOf(tree), labels }
}

/**
 * The GitHub cross-references of a Markdown text (CTX-1900): `owner/repo#N`
 * in each file, and `#N` and `GH-N` in a file of a repository
 * (`owner/repo`). A file with no repository, for example a chat thread,
 * cannot say which repository a bare `#N` names. The key is the key of the
 * URL of the item, so a reference and the URL give one link. Code and a URL
 * are not a reference, and neither is a hex color (`#a1b2c3`), an HTML
 * entity (`&#35;`) or a word before `#` (`C#7`). `labelRule` decides about
 * the label of a link.
 */
function* githubReferences(
  text: string,
  path: string,
  repository: string | null,
): Generator<TextReference> {
  if (!/#[1-9]|GH-[1-9]/.test(text)) return
  const { prose, labels } = proseOf(text)
  yield* githubReferencesOf(prose, repository)
  // Many links by reference can share one long destination.
  const rules = new Map<string, ReturnType<typeof labelRule>>()
  for (const { label, destination } of labels) {
    const namesItem = rules.get(destination) ?? labelRule(path, destination)
    rules.set(destination, namesItem)
    for (const reference of githubReferencesOf(label, repository))
      if (namesItem(reference.text)) yield reference
  }
}

/**
 * The rule for the references (`#12`) in the label of a link to
 * `destination`, in the file at `path`: true when the reference names an
 * item. Only a GitHub issue or pull request has such labels, for example the
 * name of a chat topic. A destination that is an item itself gives the only
 * link: a path, a URL with a key, and the page of an item with the same
 * number in another tracker (`[Bug #12](https://bugs.example.com/?id=12)`).
 * The last part of the path or the query value `id` identifies it. Another
 * number in the URL does not, for example the channel of a chat topic.
 */
export function labelRule(
  path: string,
  destination: string,
): (reference: string) => boolean {
  if (
    connectorMirrorRoot(path) !== "github" ||
    !/^https?:/i.test(destination) ||
    !URL.canParse(destination) ||
    referenceKeysOfUrl(destination).length > 0
  )
    return () => false
  const { pathname, searchParams } = new URL(destination)
  const ids = [
    pathname.split("/").filter(Boolean).at(-1),
    searchParams.get("id"),
  ]
  return (reference) => !ids.includes(reference.replace(/^.*\D/, ""))
}

/** A reference in a text or in the label of a link, not a URL. */
type TextReference = { index: number; text: string; key: string }

/**
 * The GitHub cross-references of `prose`, a text with no code and no URL
 * (see `githubReferences`).
 */
function* githubReferencesOf(
  prose: string,
  repository: string | null,
): Generator<TextReference> {
  const reference = (match: RegExpExecArray, repo: string, number: string) => {
    const key = githubIssueOrPullDedupKey(
      `https://github.com/${repo}/issues/${number}`,
    )
    return key ? [{ index: match.index, text: match[0], key }] : []
  }
  for (const match of prose.matchAll(
    /(?<![\w./-])([A-Za-z0-9][\w.-]*\/[\w.-]+)#([1-9]\d*)(?!\w)/g,
  ))
    yield* reference(match, match[1] ?? "", match[2] ?? "")
  if (!repository) return
  for (const match of prose.matchAll(/(?<![\w&#./-])#([1-9]\d*)(?!\w)/g))
    yield* reference(match, repository, match[1] ?? "")
  for (const match of prose.matchAll(/(?<![\w-])GH-([1-9]\d*)(?![\w-])/g))
    yield* reference(match, repository, match[1] ?? "")
}

/**
 * The GitLab cross-references of `prose`, a text of a GitLab mirror file with
 * no code and no URL: `!12` (a merge request) and `#12` (an issue) of its own
 * `project`, and `acme/web!12` and `acme/web#12`. A file of an epic has no
 * project.
 */
function* gitlabReferencesOf(
  prose: string,
  project: string | null,
): Generator<TextReference> {
  for (const match of prose.matchAll(
    /(?<![\w&#!./-])([A-Za-z0-9_][\w.-]*(?:\/[\w.-]+)+)?([!#])([1-9]\d*)(?!\w)/g,
  )) {
    const path = match[1] ?? project
    if (path)
      yield {
        index: match.index,
        text: match[0],
        key: gitlabItemKey(path, match[2] === "!" ? "!" : "#", match[3] ?? ""),
      }
  }
}

/**
 * `pull request #12` in a Bitbucket mirror file, the form that Bitbucket writes
 * in a merge commit, names a pull request of its own `repository`. A bare `#12`
 * can also name an issue of the tracker that Bitbucket removed.
 */
function* bitbucketReferencesOf(
  prose: string,
  repository: string | null,
): Generator<TextReference> {
  if (!repository) return
  for (const match of prose.matchAll(/\bpull request #([1-9]\d*)(?!\w)/gi))
    yield {
      index: match.index,
      text: match[0],
      key: bitbucketPullRequestKey(repository, match[1] ?? ""),
    }
}

/** The cross-references of `prose` in the tracker of the file at `path`. */
function trackerReferencesOf(prose: string, path: string) {
  const root = connectorMirrorRoot(path)
  if (root === "bitbucket")
    return bitbucketReferencesOf(prose, bitbucketMirrorRepository(path))
  return root === "gitlab"
    ? gitlabReferencesOf(prose, gitlabMirrorProject(path))
    : githubReferencesOf(prose, githubRepositoryOfPath(path))
}

/**
 * The Linear identifiers of a text. A file names no Linear team, so each
 * identifier in capitals is a key. A large file can hold millions of them,
 * so they come one at a time.
 */
function* linearReferencesOf(text: string): Generator<TextReference> {
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9]{0,9}-\d+\b/g)) {
    const key = linearIssueKey(match[0])
    if (key) yield { index: match.index, text: match[0], key }
  }
}

/**
 * The references of `prose` that are no URL, in the order of the text, for a
 * reader that shows where a file states a link. `path` is the path of the
 * file.
 */
export function textReferences(prose: string, path: string): TextReference[] {
  return [
    ...trackerReferencesOf(prose, path),
    ...linearReferencesOf(prose),
  ].sort((a, b) => a.index - b.index)
}

/**
 * Texts of which each reference to `key` in the file at `path` holds one, in
 * any case. They find the chunks to look in, and other chunks can hold them
 * too. The keys that only the front matter names have none.
 */
export function textsOfKey(key: string, path: string): string[] {
  if (key.startsWith("changed:") || key.startsWith(LINEAR_ID_KEY_PREFIX))
    return []
  const [, repository, number] = /^ghn:(.*)#(\d+)$/.exec(key) ?? []
  if (repository && number)
    return [
      `${repository}#${number}`,
      `${repository}/issues/${number}`,
      `${repository}/pull/${number}`,
      // A bare number names an item of the repository of its own file.
      ...(githubRepositoryOfPath(path)?.toLowerCase() === repository
        ? [`#${number}`, `GH-${number}`]
        : []),
    ]
  const [, project, sigil, iid] = /^gl:(.*)([!#&])(\d+)$/.exec(key) ?? []
  if (project && sigil && iid) {
    const kinds =
      sigil === "!"
        ? ["merge_requests"]
        : ["work_items", sigil === "#" ? "issues" : "epics"]
    return [
      `${project}${sigil}${iid}`,
      ...kinds.map((kind) => `${project}/-/${kind}/${iid}`),
      ...(gitlabMirrorProject(path) === project ? [`${sigil}${iid}`] : []),
    ]
  }
  const [, bitbucket, pullRequest] = /^bb:(.*)#(\d+)$/.exec(key) ?? []
  if (bitbucket && pullRequest)
    return [
      `${bitbucket}/pull-requests/${pullRequest}`,
      ...(bitbucketMirrorRepository(path) === bitbucket
        ? [`pull request #${pullRequest}`]
        : []),
    ]
  // A permalink of a reply names the time of its thread in `thread_ts`.
  const thread = /^thr:slack:[^:]+:(\d+)\.(\d+)$/.exec(key)
  if (thread) return [`p${thread[1]}${thread[2]}`, `${thread[1]}.${thread[2]}`]
  const id = key.slice(key.lastIndexOf(":") + 1).replace(/@.*$/, "")
  const uuid = /^notion:(.{8})(.{4})(.{4})(.{4})(.{12})$/.exec(key)
  return uuid ? [id, uuid.slice(1).join("-")] : [id]
}

/** The repository (`owner/repo`) of a GitHub mirror file, from its path. */
const githubRepositoryOfPath = (path: string) =>
  /^github\/(?:issues|pulls)\/([\w.-]+\/[\w.-]+)\/[^/]+\.md$/.exec(path)?.[1] ??
  null

/**
 * The knowledge units that the text of an issue names, as `MENTIONS` links
 * with the confidence of the rule that found each one (CTX-1502). The
 * rules use only the issue file, so its rows do not depend on other files
 * (ADR-066 decision 5). Most keys name no document; the read drops such a
 * link, and it weighs each other one by how many files mention its key.
 * The rules, from the highest confidence:
 * - 0.9: a file path, which names each package root below the repository
 *   top that can hold it, in each repository of the issue, and a GitHub
 *   permalink of a file, in its own repository; a method and an HTTP path.
 *   The Repository and the top hold each path, also a file of the reporter
 *   (`src/main.rs`), so a match on them is no evidence.
 * - 0.8: an HTTP path with no method, in a code span or under `/api`; a
 *   label `area/<name>` or `component/<name>`; a full code span with a
 *   lowercase letter.
 * - 0.7: a name with `-` or `_` in the title or the text (`client-go`);
 *   the first part of a path with `::`, also in fenced code
 *   (`build_helper::git::…`, `use run_make_support::{…}`), which names a
 *   crate or a namespace (CTX-1579).
 * - 0.6: two to four words of a run of words that each start with a
 *   capital letter, not in a heading (`Amazon S3`, `The Catalog API`), and a
 *   word before `API`, `backend` or `frontend` in any case (`the
 *   notifications API`, `Notifications backend`), in the title or the text
 *   (CTX-1579). These are the names of products, which have no `-` or `_`.
 * A plain word of the title or the text is not a rule, also the first word
 * of a title before a colon (`Bug: …`): most such words name nothing, and
 * some name the wrong unit (`kind`). A name of one or two characters is a
 * variable more often than a unit (`x`), so it is not a mention.
 */
function mentionLinks(input: {
  title: string
  body: string
  attributes: Record<string, unknown>
  repositories: readonly string[]
  urls: readonly string[]
}): ReferenceLink[] {
  const links: ReferenceLink[] = []
  const mention = (key: string, confidence: number, text: string) =>
    links.push({
      key,
      predicate: "MENTIONS",
      confidence,
      validFrom: null,
      text,
    })
  const mentionName = (name: string, confidence: number, text: string) => {
    if (name.trim().length > 2) mention(nameKey(name), confidence, text)
  }
  // A GitHub permalink of a file names the folders of the file in its own
  // repository.
  for (const url of input.urls) {
    let blob: ReturnType<typeof githubBlobOf> = null
    try {
      blob = githubBlobOf(url)
    } catch {
      // A malformed escape in the URL: it names no file.
    }
    if (blob)
      for (const key of folderKeysOf(blob.repository, blob.path))
        mention(key, 0.9, url)
  }
  // Each other URL is a link of its own, not a path or a name.
  const body = input.urls.reduce(
    (text, url) => text.replaceAll(url, " "),
    input.body,
  )
  const prose = withoutFences(body)
  const spans = Array.from(prose.matchAll(/`([^`\n]+)`/g), (m) =>
    (m[1] ?? "").trim(),
  )

  // The path and the operation rules also read fenced code, because a stack
  // trace or a request log names real files and operations. The name rules
  // read only the prose, except the rule of the first part of a `::` path
  // (below). A path from `./` or `../` is a local file of the
  // reporter, and a path whose first folder holds a dot is a Go import path
  // or a host (`k8s.io/…`). Neither names a file of the repository.
  for (const match of body.matchAll(
    /(?<![\w/.:~-])((?:[\w-]+\/)(?:[\w.-]+\/)*[\w-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?![\w/])/g,
  )) {
    const file = match[1] ?? ""
    for (const repository of input.repositories)
      for (const key of folderKeysOf(repository, file))
        mention(key, 0.9, match[0])
  }
  // A method and a path on one line, also with the path in a code span
  // (GET `/orders/`). The key of the operation drops an end slash. In a code
  // span, the method can be in lowercase (`createRouter() get /entities`);
  // in the prose, a lowercase method is a verb more often (`you get /api`).
  const operationRule = `\\b(${HTTP_METHODS})[ \\t]+(\`?)(\\/(?:[\\w./{}:-]*[\\w}])?\\/?)\\2`
  const operation = new RegExp(operationRule, "g")
  for (const match of [
    ...body.matchAll(operation),
    ...spans.flatMap((span) => [
      ...span.matchAll(new RegExp(operationRule, "gi")),
    ]),
  ])
    mention(operationKey(match[1] ?? "", match[3] ?? ""), 0.9, match[0])

  // A path with its method names only the operation of that method, so the
  // rules of a path with no method do not read it.
  const pathText = prose.replace(operation, " ")
  for (const [, span = ""] of pathText.matchAll(/`([^`\n]+)`/g))
    if (/^(?:\/[\w.{}:-]+)+\/?$/.test(span.trim()))
      mention(operationPathKey(span.trim()), 0.8, span.trim())
  for (const match of pathText.matchAll(
    /(?<![\w./-])\/apis?\/(?:[\w./{}:-]*[\w}])?/g,
  ))
    mention(operationPathKey(match[0]), 0.8, match[0])
  for (const label of asStringArray(input.attributes.labels)) {
    const name = /^(?:area|component)\/(.+)$/.exec(label)?.[1]
    if (name) mentionName(name, 0.8, "")
  }
  // A code span with no lowercase letter is a constant or an environment
  // variable (`HOME`), and a span from `/` is a path: neither is the name
  // of a unit.
  for (const span of spans)
    if (/[a-z]/.test(span) && !span.startsWith("/"))
      mentionName(span, 0.8, span)

  // The name of a file names a page, not a unit
  // (`docs/concepts/dynamic-resource-allocation.md`), so the name rule does
  // not read it. A folder of the path can name a unit (`client-go/tools`).
  // A login is not a unit either: a handle (`@k8s-ci-robot`) and the heading
  // of a mirrored comment (`### <time> · <login>`).
  const nameText = `${input.title}\n${prose}`
    .replace(/^### \S+ · .*$/gm, " ")
    .replace(/@[\w/-]+/g, " ")
    .replace(/[\w-]+\.[A-Za-z][A-Za-z0-9]{0,7}(?![\w/-])/g, " ")
  for (const match of nameText.matchAll(
    /(?<![\w.-])[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+(?![\w-])/gi,
  ))
    mentionName(match[0], 0.7, match[0])
  // The first part of a path names its crate or namespace in code too: a
  // stack trace or an import names real code.
  for (const [, root = ""] of body.matchAll(
    /(?<![\w:])([A-Za-z_]\w*)::[\w{*<]/g,
  ))
    mentionName(root, 0.7, root)

  // A product name: each part of two to four words of a capitalized run,
  // because the run can hold words of the sentence before or after the
  // name (`The Catalog API`, `Amazon S3 SDK`). One capitalized word is the
  // start of a sentence more often than a name, and a word of one letter is
  // a pronoun or an article (`But I`). A heading of the body
  // is the label of an issue template (`Expected Behavior`) more often than
  // a name; the title is not in a heading.
  for (const [run] of nameText
    .replace(/^#{1,6} .*$/gm, " ")
    .matchAll(
      /(?<![\w.-])[A-Z][A-Za-z0-9]+(?: [A-Z][A-Za-z0-9]+)+(?![\w-])/g,
    )) {
    const words = run.split(" ")
    for (let start = 0; start < words.length - 1; start++)
      for (let end = start + 2; end <= Math.min(words.length, start + 4); end++)
        mentionName(words.slice(start, end).join(" "), 0.6, run)
  }
  for (const [name] of nameText.matchAll(
    /(?<![\w.-])[a-z]\w* (?:api|backend|frontend)\b/gi,
  ))
    mentionName(name, 0.6, name)
  return links
}

/**
 * The reference keys of one parsed file.
 * - `keys`: from the front matter of a mirror file (`notion_id`, `url`,
 *   `identifier`, the `id` of a Linear file), from the path of a
 *   Confluence page or a Slack thread, the `CHANGED` keys of a package or a
 *   Repository file, and the keys by which an issue can mention a knowledge
 *   unit (`name:`, `op:`, `oppath:`).
 * - `links`: the provider URLs and the Linear identifiers of the body, the
 *   `PART_OF` and `HAS_LABEL` links of a Linear issue to the Linear ids of
 *   its parent, project, team and labels (CTX-1716), the page id of a
 *   relative Confluence link, the `CHANGED` claims of a merged pull
 *   request, and the `MENTIONS` links of an issue (`mentionLinks`).
 *
 * A key that the file states for itself gives no link.
 */
export function fileReferences(input: {
  path: string
  kind: string | null
  body: string
  /** The link destinations of the body. */
  links: readonly string[]
  attributes: Record<string, unknown>
  /**
   * Path of each GitHub or plain git source file → its repository URL. A change of the
   * sources starts a full rebuild (ADR-067 decision 4).
   */
  sourceRepositories: ReadonlyMap<string, string>
}): FileReferences {
  const { path, attributes } = input
  const keys = new Set([
    ...mirrorUnitKeys(path, attributes, referenceKeysOfUrl),
    ...mentionTargetKeys(path, input.kind, attributes),
  ])
  const target = changeTargetOf(
    { path, kind: input.kind, attributes },
    input.sourceRepositories,
  )
  if (target && target !== "invalid_root")
    for (const repository of target.repositories)
      keys.add(changedKey(repository, target.root))

  const links = new Map<string, ReferenceLink>()
  // The first link of a predicate and a key wins, so a rule with a higher
  // confidence comes first.
  const add = (link: ReferenceLink) => {
    const id = `${link.predicate}\0${link.key}`
    if (!keys.has(link.key) && !links.has(id)) links.set(id, link)
  }
  const linkTo = (key: string, text: string) =>
    add({ key, predicate: "LINKS_TO", confidence: 1, validFrom: null, text })

  // A pull request that closed an issue is linked from the time of the
  // close (CTX-1516): the `closedBy` of a GitHub issue (the mirror also
  // writes it in the `## Closed by` section), or a merged pull request of a
  // done or canceled Linear issue (CTX-1526). It comes first, so the link of
  // the body URL does not replace it.
  const closing = closingPullRequests(attributes)
  for (const url of closing?.urls ?? [])
    if (closing && URL.canParse(url))
      for (const key of referenceKeysOfUrl(url))
        add({
          key,
          predicate: "LINKS_TO",
          confidence: 1,
          validFrom: closing.closedAt,
          text: url,
        })

  const urls = extractUrls(input.body)
  for (const url of urls) {
    // Text that only looks like a URL (a template or a placeholder host)
    // names nothing (CTX-1088).
    if (!URL.canParse(url)) continue
    for (const key of referenceKeysOfUrl(url)) linkTo(key, url)
  }
  // An identifier in a URL or in a Linear link is part of that link. The
  // longest URL goes first, so that no URL leaves the tail of a longer one
  // (`#41` of `…/docs#41` after `…/docs`).
  const text = [...urls]
    .sort((a, b) => b.length - a.length)
    .reduce(
      (body, url) => body.replaceAll(url, " "),
      input.body.replace(
        /\[[^\]]*\]\((https?:\/\/linear\.app\/[^)\s]*)\)/gi,
        " ",
      ),
    )
  // An identifier that names no file (for example `SHA-256`) is a `missing`
  // target when it is read, and it stores no placeholder row.
  for (const { text: identifier, key } of linearReferencesOf(text))
    linkTo(key, identifier)
  // The repository of a GitHub mirror file names the repository of a bare
  // `#N` (CTX-1900).
  // A file with no valid `repository` takes it from its mirror path.
  const repository =
    connectorMirrorRoot(path) === "github"
      ? typeof attributes.repository === "string" &&
        /^[\w.-]+\/[\w.-]+$/.test(attributes.repository)
        ? attributes.repository
        : githubRepositoryOfPath(path)
      : null
  const references =
    connectorMirrorRoot(path) === "gitlab" ||
    connectorMirrorRoot(path) === "bitbucket"
      ? trackerReferencesOf(proseOf(input.body).prose, path)
      : githubReferences(input.body, path, repository)
  for (const { text: reference, key } of references) linkTo(key, reference)
  for (const link of linearIssueIdLinks(path, attributes)) add(link)
  // A relative link to a Confluence page also names the page id, so that it
  // finds the page after the page moved.
  const dir = path.split("/").slice(0, -1).join("/")
  for (const href of input.links) {
    const page = confluencePageIdOfPath(resolveHydrateLink(dir, href))
    if (page) linkTo(confluencePageDedupKey(page), href)
  }

  // A merged pull request changed each package whose root holds a changed
  // file, and its repository.
  const pull =
    input.kind === "PullRequest" ? mergedPullRequest(attributes) : null
  if (pull)
    for (const file of pull.paths)
      for (const key of [
        changedKey(pull.repositoryUrl, null),
        changedKey(pull.repositoryUrl, ""),
        ...folderKeysOf(pull.repositoryUrl, file),
      ])
        add({
          key,
          predicate: "CHANGED",
          confidence: 1,
          validFrom: pull.mergedAt,
          text: "",
        })

  // The repositories of a GitHub issue are those of its `sources`, which the
  // mirror writes (`stampMirrorFiles`), as for a package unit. The source of
  // a GitLab issue selects many projects, so its path names the repository.
  const gitlabProject = gitlabMirrorProject(path)
  if (input.kind === "Issue")
    for (const link of mentionLinks({
      title: typeof attributes.title === "string" ? attributes.title : "",
      body: input.body,
      attributes,
      repositories: gitlabProject
        ? [`https://gitlab.com/${gitlabProject}`]
        : sourceRepositoriesOf(attributes, input.sourceRepositories),
      urls,
    }))
      add(link)
  return { keys: [...keys].sort(), links: [...links.values()] }
}
