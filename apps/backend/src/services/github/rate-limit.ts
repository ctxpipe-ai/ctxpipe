/** The headers of the answer that a GitHub error holds. */
export function githubErrorHeaders(
  error: unknown,
): Record<string, string | number | undefined> {
  const { response } = (error ?? {}) as {
    response?: { headers?: unknown } | null
  }
  return response?.headers && typeof response.headers === "object"
    ? (response.headers as Record<string, string | number | undefined>)
    : {}
}

/** GitHub limits the calls: a 429, or a 403 that is not a refused access. */
export function isGithubRateLimitError(error: unknown): boolean {
  const { status, message } = (error ?? {}) as {
    status?: number
    message?: string
  }
  if (status === 429) return true
  if (status !== 403) return false
  const headers = githubErrorHeaders(error)
  const text = (message ?? "").toLowerCase()
  return (
    headers["retry-after"] !== undefined ||
    String(headers["x-ratelimit-remaining"]) === "0" ||
    text.includes("rate limit") ||
    text.includes("abuse detection")
  )
}
