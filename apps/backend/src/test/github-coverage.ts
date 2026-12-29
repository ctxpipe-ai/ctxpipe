import { HttpResponse, http, type RequestHandler } from "msw"

import { stubGithubApp } from "./ingest-github.js"

/**
 * GitHub answers for the coverage check of a repository. The App covers each
 * repository, but not the ones in `foreign`. While `refusal` is set, GitHub
 * refuses each token with it. `minted` and `asked` list the repositories of the
 * token requests and of the repository reads. Call it before the file reads
 * the environment: it stubs the App credentials that sign the request.
 */
export function githubCoverage() {
  stubGithubApp()
  const github = {
    foreign: new Set<string>(),
    refusal: null as { status: number; message: string } | null,
    minted: [] as string[],
    asked: [] as string[],
    handlers: [] as RequestHandler[],
  }
  github.handlers = [
    http.post(
      "https://api.github.com/app/installations/:id/access_tokens",
      async ({ request }) => {
        const body = (await request.json()) as { repositories: string[] }
        github.minted.push(...body.repositories)
        if (github.refusal)
          return HttpResponse.json(
            { message: github.refusal.message },
            { status: github.refusal.status },
          )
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
      return HttpResponse.json({ id: github.foreign.has(name) ? 2 : 1 })
    }),
  ]
  return github
}
