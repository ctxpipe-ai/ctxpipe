import { isDeepStrictEqual } from "node:util"

import { parseYamlObject, splitFrontMatter } from "../ingestion/front-matter.js"
import type { HOST_FIELDS } from "../ingestion/patch-validator.js"
import { SOURCE_FILES_FOLDER } from "../workspace-sources/source-file.js"
import { SOURCE_PROVIDERS } from "../workspace-sources/sources-file.js"
import { foldPath } from "./case-duplicates.js"

/**
 * The Workspace paths that no agent write can change without a pull request
 * (CTX-722, CTX-721). A source grants data flow, so a person must review a
 * change to its config: `.ctxpipe/` holds the old sources config, and each
 * file under `sources/` is one source. The patch validator, the ingest ref
 * broker and the semantic merge write without a pull request, so they refuse
 * these paths. Conversation publish pushes only to the session branch, so it
 * allows them. Each agent write path must call this one function. The
 * Workspace format file `.ctxpipe/workspace.yaml` is in `.ctxpipe/`, so only
 * bootstrap and an upgrade pull request change its format. The Always update
 * action of an owner or admin changes only its `upgrades` setting.
 *
 * True when `path` is a host-only folder or a file in one. `path` is relative
 * to the Workspace root folder. The root folder can move, so `.ctxpipe/` and
 * `sources/<provider>/` are host-only at each depth. The `sources/` folder
 * directly below the root folder is host-only, whatever it holds. A nested
 * `sources` folder that holds no provider folder is an ordinary folder. The
 * check reads the full repository path, because `rootPath` can itself be a
 * part of such a folder. A writer that writes only `knowledge/` or connector
 * mirror files gives `""`: under each root folder, no path of it can be a
 * source file. The match ignores case, so a checkout on a case-insensitive
 * file system cannot write the folder under another spelling.
 */
export function isHostOnlyPath(path: string, rootPath: string): boolean {
  if (foldPath(path).split("/")[0] === SOURCE_FILES_FOLDER) return true
  const segments = foldPath(rootPath ? `${rootPath}/${path}` : path).split("/")
  return segments.some(
    (segment, index) =>
      segment === ".ctxpipe" ||
      (segment === SOURCE_FILES_FOLDER &&
        index + 2 < segments.length &&
        SOURCE_PROVIDERS.some((name) => name === segments[index + 1])),
  )
}

/**
 * The refusal message for the first host-only path in `paths`, or null. A
 * file job commits to the default branch without a pull request, so it must
 * not touch these paths.
 */
export function hostOnlyRefusal(
  paths: readonly string[],
  rootPath: string,
): string | null {
  const hostOnly = paths.find((path) => isHostOnlyPath(path, rootPath))
  return hostOnly
    ? `${hostOnly} is host-only. Change it through a pull request.`
    : null
}

/**
 * The host fields that give a file to ingestion (ADR-052 section 3): a file
 * with `generated_by: ctxpipe-extract` and a source in `sources` is the
 * source's file, which ingestion can rewrite or delete. The other host fields
 * do not change who owns a file.
 */
type OwnershipField = Extract<
  (typeof HOST_FIELDS)[number],
  "generated_by" | "sources"
>

/**
 * The text as it is, and each side of its Git conflicts with the lines that
 * the two sides share. Conflict markers in front matter make its YAML not
 * valid, so the fields of the file can be read only from its sides (CTX-1105).
 * A marker with no complete conflict is ordinary text.
 */
function conflictVersions(text: string): string[] {
  const lines = text.split("\n")
  const current: string[][] = []
  const incoming: string[][] = []
  /** The first line after the last complete conflict. */
  let rest = 0
  let open = -1
  let middle = -1
  for (const [index, line] of lines.entries()) {
    if (open < 0) {
      if (/^<{7} /.test(line)) open = index
    } else if (middle < 0) {
      if (line === "=======") middle = index
    } else if (/^>{7} /.test(line)) {
      const shared = lines.slice(rest, open)
      current.push(shared, lines.slice(open + 1, middle))
      incoming.push(shared, lines.slice(middle + 1, index))
      rest = index + 1
      open = -1
      middle = -1
    }
  }
  if (rest === 0) return [text]
  return [
    text,
    ...[current, incoming].map((side) =>
      [...side, lines.slice(rest)].flat().join("\n"),
    ),
  ]
}

/**
 * The front matter of each version of `text` that has valid front matter. A
 * file with Windows line ends has the same fields as one without them.
 */
function frontMatterVersions(text: string): Record<string, unknown>[] {
  return conflictVersions(text.replaceAll("\r\n", "\n")).flatMap((version) => {
    const front = splitFrontMatter(version)
    const fields = front ? parseYamlObject(front.yaml) : null
    return fields ? [fields] : []
  })
}

/**
 * The ownership field that an agent write adds or changes, or null. Only the
 * host sets these fields. An agent can remove them, or remove an entry from
 * `sources`, because that gives the file to people. `before` is null for a
 * new file. When `before` is a list, a value that one of its files has is
 * not added: a merge of two host versions can keep the sources of both
 * (CTX-1471).
 *
 * A file with conflict markers counts as its two sides, in `before` and in
 * `after`. Thus an agent can finish a merge that the host left open, and it
 * cannot hide a new field in markers and take it out in a later push.
 */
export function addedOwnershipField(
  before: string | null | ReadonlyArray<string | null>,
  after: string,
): OwnershipField | null {
  const bases = (Array.isArray(before) ? before : [before]).flatMap((text) =>
    text === null ? [] : frontMatterVersions(text),
  )
  const kept = bases.flatMap((base) =>
    Array.isArray(base.sources) ? base.sources : [],
  )
  for (const next of frontMatterVersions(after)) {
    if (
      "generated_by" in next &&
      !bases.some((base) =>
        isDeepStrictEqual(next.generated_by, base.generated_by),
      )
    )
      return "generated_by"
    if (
      "sources" in next &&
      !(
        Array.isArray(next.sources) &&
        next.sources.every((source) =>
          kept.some((old) => isDeepStrictEqual(old, source)),
        )
      )
    )
      return "sources"
  }
  return null
}
