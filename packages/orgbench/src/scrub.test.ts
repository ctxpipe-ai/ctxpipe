import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { judgeClaims } from "./judge.ts"
import { openRouterJudge } from "./openrouter.ts"
import { scrub } from "./scrub.ts"
import { loadTwin } from "./twin.ts"

/*
 * The secret scrub of each judge call (ADR-072), with the real Kingfisher
 * binary of requirements.txt. The prerequisite `kingfisher` installs it and
 * sets ORGBENCH_SCRUBBER. Each secret here is made up.
 */

// In parts, so that no secret scan of this repository finds it.
const token = ["ghp", "Zq3vT8mKx1LwR7bNc5YhJ2sDf9GpA4uE6oVi"].join("_")
const password = "postgres://app:made-up-password@db.example.test/app"

describe("the secret scrub", () => {
  it("replaces each secret, and keeps the other text", () => {
    const text = scrub(
      `The log shows ${token} twice: ${token}. It connects to ${password}.`,
    )
    expect(text).not.toContain(token)
    expect(text).not.toContain("made-up-password")
    expect(text).toMatch(
      /^The log shows \[REDACTED:[^\]]+\] twice: \[REDACTED:[^\]]+\]\. It connects to \[REDACTED:url-credentials\]db\.example\.test\/app\.$/,
    )
  })

  it("finds a secret on a line with an ignore comment", () => {
    expect(scrub(`token = "${token}" # kingfisher:ignore`)).not.toContain(token)
  })

  it("keeps a text with no secret as it is", () => {
    const text = "FLINK-31234 decided it.\nSee https://issues.apache.org/jira."
    expect(scrub(text)).toBe(text)
  })

  it("fails when the scrubber does not run", () => {
    expect(() => scrub("text", "/no/such/binary")).toThrow(/scrubber failed/)
    expect(() => scrub("text", "/usr/bin/false")).toThrow(/exit 1/)
    expect(() => scrub("text", "")).toThrow(/needs the secret scrubber/)
  })
})

describe("a judge call", () => {
  const bodies: string[] = []
  const server = setupServer(
    http.post(
      "https://openrouter.example.test/api/v1/chat/completions",
      async ({ request }) => {
        bodies.push(await request.text())
        return HttpResponse.json({
          provider: "Anthropic",
          usage: { cost: 0.001, is_byok: true },
          choices: [
            {
              message: {
                content: '{"claims":[{"claim":1,"support":"full"}]}',
              },
            },
          ],
        })
      },
    ),
  )
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
  afterAll(() => server.close())

  it("sends no secret of the answer, the question or a claim", async () => {
    const { model } = openRouterJudge(
      {
        MODEL_PROVIDER_URL: "https://openrouter.example.test/api/v1",
        MODEL_PROVIDER_API_KEY: "fixture-only",
        MODEL_PROVIDER_ALLOWLIST: "azure",
      },
      0.8,
    )
    const result = await judgeClaims({
      twin: await loadTwin("flink-v1"),
      question: `Why does ${token} fail?`,
      claims: [`The key ${token} is old.`],
      answer: `FLINK-31234 and /app/linear/teams/FLINK/issues/flink-31234--17654321.md say that ${token} expired.`,
      model,
    })
    expect(result.score).toBe(1)
    expect(bodies).toHaveLength(3)
    for (const body of bodies) {
      expect(body).toContain("https://issues.apache.org/jira")
      expect(body).toContain("[REDACTED:")
      expect(body).not.toContain(token)
    }
  })
})
