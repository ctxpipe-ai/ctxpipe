import { generateKeyPairSync } from "node:crypto"

import { HttpResponse, http, type RequestHandler } from "msw"

/**
 * GitHub answers for the coverage check of a repository. The App covers each
 * repository, but not the ones in `foreign`. It gives no answer while `down`
 * is true, or for the ones in `unanswered`. `minted` and `asked` list the
 * repositories of the token requests and of the repository reads. Call it
 * before the file reads the environment: it sets the App credentials that sign
 * the request. They are no `vi.stubEnv`, because `turnBillingOn` ends with
 * `vi.unstubAllEnvs`, which removes the stubs of the whole file.
 */
export function githubCoverage() {
  process.env.GITHUB_APP_ID = "12345"
  process.env.GITHUB_PRIVATE_KEY = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey
  const github = {
    foreign: new Set<string>(),
    unanswered: new Set<string>(),
    down: false,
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
      return github.down || github.unanswered.has(name)
        ? HttpResponse.json({}, { status: 502 })
        : HttpResponse.json({ id: github.foreign.has(name) ? 2 : 1 })
    }),
  ]
  return github
}
