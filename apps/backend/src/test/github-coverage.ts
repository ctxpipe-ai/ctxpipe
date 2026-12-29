import { generateKeyPairSync } from "node:crypto"

import { HttpResponse, http, type RequestHandler } from "msw"

/**
 * GitHub answers for the coverage check of a repository. The App covers each
 * repository, but not the ones in `foreign`, and it gives no answer while
 * `down` is true. `asked` lists the repositories of the checks. Call it before
 * the file reads the environment: it sets the App credentials that sign the
 * request.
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
    down: false,
    asked: [] as string[],
    handlers: [] as RequestHandler[],
  }
  github.handlers = [
    http.post(
      "https://api.github.com/app/installations/:id/access_tokens",
      () =>
        HttpResponse.json(
          {
            token: "fixture-only-coverage-token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            permissions: { contents: "read", metadata: "read" },
            repositories: [{ id: 1 }],
          },
          { status: 201 },
        ),
    ),
    http.get("https://api.github.com/repos/:owner/:repo", ({ params }) => {
      const name = `${params.owner}/${params.repo}`
      github.asked.push(name)
      return github.down
        ? HttpResponse.json({}, { status: 502 })
        : HttpResponse.json({ id: github.foreign.has(name) ? 2 : 1 })
    }),
  ]
  return github
}
