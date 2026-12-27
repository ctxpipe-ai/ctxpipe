import { posix } from "node:path"
import { setImmediate } from "node:timers/promises"

import {
  type ConnectorAssetBudget,
  connectorAssetCommitFile,
  connectorAssetDownloadLimit,
  connectorBlobUnchanged,
  consumeConnectorAssetCandidate,
  consumeConnectorAssetTransferBytes,
  createConnectorAssetBudget,
  downloadConnectorAsset,
} from "../connectors/assets.js"
import { readBoundedBytes } from "../connectors/bounded-json.js"
import type { GitFileChange } from "../git/file-change.js"
import {
  graphUrl,
  type MicrosoftGraph,
  requestGraph,
} from "../microsoft-graph/request.js"
import {
  type TeamsMessage,
  type TeamsThread,
  teamsMessageSegments,
} from "./client.js"
import {
  teamsAssetKey,
  teamsHostedContentId,
  teamsImageSources,
} from "./converter.js"

/** The extension of an image, from its first bytes. Else it is no image. */
function imageExtension(bytes: Buffer): string | null {
  const start = bytes.subarray(0, 12).toString("latin1")
  if (start.startsWith("\x89PNG\r\n\x1a\n")) return "png"
  if (start.startsWith("\xff\xd8\xff")) return "jpg"
  if (/^GIF8[79]a/.test(start)) return "gif"
  return /^RIFF.{4}WEBP$/s.test(start) ? "webp" : null
}

async function readImage(input: {
  graph: MicrosoftGraph
  segments: string[]
  src: string
  budget: ConnectorAssetBudget
}): Promise<Buffer | null> {
  const { graph, src, budget } = input
  const hosted = teamsHostedContentId(src)
  if (!hosted) {
    const result = await downloadConnectorAsset({ url: src, budget })
    return result.status === "downloaded" ? result.bytes : null
  }
  if (!consumeConnectorAssetCandidate(budget)) return null
  try {
    // https://learn.microsoft.com/en-us/graph/api/chatmessagehostedcontent-get
    const response = await requestGraph(
      graph,
      graphUrl([...input.segments, "hostedContents", hosted, "$value"]),
      budget.deadlineAt,
    )
    const bytes = await readBoundedBytes(
      response,
      connectorAssetDownloadLimit(budget).maxBytes,
    )
    return consumeConnectorAssetTransferBytes(budget, bytes.length)
      ? bytes
      : null
  } catch {
    // The file says that the image is not copied.
    return null
  }
}

/**
 * The images that the messages show, under `assets/` of the thread. An image
 * that cannot be read now keeps the copy of an earlier capture.
 */
export async function captureTeamsImages(input: {
  graph: MicrosoftGraph
  thread: TeamsThread
  root: string
  messages: readonly TeamsMessage[]
  /** `sha` is null when not each Workspace has the same file. */
  existing: ReadonlyArray<{ path: string; sha: string | null }>
}): Promise<{
  files: GitFileChange[]
  /** The paths of images that are in the repository already. */
  keptPaths: string[]
  imageOf: (message: TeamsMessage, src: string) => string | null
}> {
  const { graph, thread, root } = input
  const budget = createConnectorAssetBudget()
  const shas = new Map(
    input.existing.map(({ path, sha }) => [path, sha ?? ""] as const),
  )
  const files: GitFileChange[] = []
  const keptPaths: string[] = []
  const paths = new Map<string, string>()
  for (const message of input.messages) {
    // Other jobs of the worker get a turn in a long thread.
    await setImmediate()
    for (const src of teamsImageSources(message)) {
      const key = teamsAssetKey(message.id, src)
      if (paths.has(key)) continue
      const bytes = await readImage({
        graph,
        src,
        budget,
        segments: teamsMessageSegments({
          ...thread,
          ...(message.id === thread.rootId ? {} : { replyId: message.id }),
        }),
      })
      const extension = bytes && imageExtension(bytes)
      if (!bytes) {
        const old = [...shas.keys()].find((path) =>
          path.startsWith(`${root}assets/${key}.`),
        )
        if (!old) continue
        keptPaths.push(old)
        // A link must work in each Workspace that gets the file.
        if (shas.get(old)) paths.set(key, posix.relative(root, old))
        continue
      }
      if (!extension) continue
      const path = `${root}assets/${key}.${extension}`
      paths.set(key, posix.relative(root, path))
      if (connectorBlobUnchanged(path, bytes, shas)) keptPaths.push(path)
      else files.push(connectorAssetCommitFile(path, bytes))
    }
  }
  return {
    files,
    keptPaths,
    imageOf: (message, src) =>
      paths.get(teamsAssetKey(message.id, src)) ?? null,
  }
}
