import { generateKeyPairSync } from "node:crypto"

import { HttpResponse, http, type RequestHandler } from "msw"

/**
 * GitHub, for the question "does this installation cover the repository?"
 * (`resolveRepoReadCoverage`). It answers yes, except for the full names in
 * `lost`, and it fails for the ones in `down`. Call it before the file reads
 * the environment: it sets the App credentials that sign the request.
 */
export function githubCoverage(): {
  handlers: RequestHandler[]
  lost: Set<string>
  down: Set<string>
} {
  process.env.GITHUB_APP_ID = "12345"
  process.env.GITHUB_PRIVATE_KEY = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey
  const lost = new Set<string>()
  const down = new Set<string>()
  return {
    lost,
    down,
    handlers: [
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
        return down.has(name)
          ? HttpResponse.json({}, { status: 502 })
          : HttpResponse.json({ id: lost.has(name) ? 2 : 1 })
      }),
    ],
  }
}
