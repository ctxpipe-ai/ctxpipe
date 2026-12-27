import { setTimeout as sleep } from "node:timers/promises"

import {
  ProviderAnswerTooLargeError,
  readBoundedBytes,
} from "../connectors/bounded-json.js"
import {
  graphUrl,
  type MicrosoftGraph,
  MicrosoftGraphError,
  requestGraph,
} from "./request.js"

/** The hosts of the download URLs of SharePoint. */
const isDownloadUrl = (location: string | null): location is string => {
  if (!location || !URL.canParse(location)) return false
  const url = new URL(location)
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    /^(?:[a-z0-9-]+\.)+(?:sharepoint\.com|svc\.ms)$/.test(url.hostname)
  )
}

/**
 * The bytes of a file. Microsoft Graph answers with a redirect to a URL that
 * holds a short-lived credential
 * (https://learn.microsoft.com/en-us/graph/api/driveitem-get-content). So the
 * download sends no token, follows no second redirect, and no error of it
 * names the URL.
 */
export async function downloadGraphFile(
  graph: MicrosoftGraph,
  segments: readonly string[],
  maxBytes: number,
  deadlineAt = Number.POSITIVE_INFINITY,
): Promise<Buffer> {
  for (let attempt = 0; ; attempt += 1) {
    const answer = await requestGraph(graph, graphUrl(segments), deadlineAt)
    if (answer.ok) return readBoundedBytes(answer, maxBytes)
    void answer.body?.cancel().catch(() => {})
    const location = answer.headers.get("location")
    if (!isDownloadUrl(location))
      throw new Error("Microsoft Graph sent the download to an unknown host")
    let status = 0
    try {
      const file = await fetch(location, {
        redirect: "manual",
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(120_000, deadlineAt - Date.now())),
        ),
      })
      if (file.ok) return await readBoundedBytes(file, maxBytes)
      void file.body?.cancel().catch(() => {})
      status = file.status
    } catch (error) {
      if (error instanceof ProviderAnswerTooLargeError) throw error
      // The error of `fetch` can hold the URL.
    }
    // The URL can end before its use, so each try asks for a new one.
    if (attempt >= 2 || Date.now() >= deadlineAt)
      throw new MicrosoftGraphError(status)
    await sleep(2 ** attempt * 1000)
  }
}
