import { HttpResponse, http, type RequestHandler } from "msw"

import { stubGithubApp } from "./ingest-github.js"

/**
 * GitHub answers for the coverage check of a repository. The App covers each
 * repository, but not the ones in `foreign`. While `refusal` is set, GitHub
 * refuses each token with it, or with `read` each repository read. `minted` counts the token requests, and `asked`
 * lists the repositories that it reads. Call it before the file reads
 * the environment: it stubs the App credentials that sign the request.
 */
export function githubCoverage() {
  stubGithubApp()
  const github = {
    foreign: new Set<string>(),
    refusal: null as {
      status: number
      message: string
      read?: boolean
      headers?: Record<string, string>
    } | null,
    minted: 0,
    asked: [] as string[],
    handlers: [] as RequestHandler[],
  }
  const refuse = ({
    status,
    message,
    headers,
  }: NonNullable<typeof github.refusal>) =>
    HttpResponse.json({ message }, { status, headers })
  github.handlers = [
    http.post(
      "https://api.github.com/app/installations/:id/access_tokens",
      () => {
        github.minted += 1
        if (github.refusal && !github.refusal.read)
          return refuse(github.refusal)
        return HttpResponse.json(
          {
            token: "fixture-only-coverage-token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            permissions: { contents: "read", metadata: "read" },
            repositories: [{ id: 1 }],
          },
          { status: 201 },
        )
      },
    ),
    http.get("https://api.github.com/repos/:owner/:repo", ({ params }) => {
      const name = `${params.owner}/${params.repo}`
      github.asked.push(name)
      if (github.refusal?.read) return refuse(github.refusal)
      return HttpResponse.json({ id: github.foreign.has(name) ? 2 : 1 })
    }),
  ]
  return github
}
