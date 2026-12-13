import { HttpResponse, http } from "msw"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { useMswServer } from "../../../../test/msw.js"
import { createLogger, withLogger } from "../../../observability/logger.js"
import { summarizeBotComments } from "./bot-comment-summary.js"
import { renderGithubPullRequest } from "./converter.js"
import comments from "./fixtures/bot-comments.json" with { type: "json" }
import type { GithubPullRequestSnapshot } from "./types.js"

/*
 * The model step of the bot comments (CTX-2134): the model provider is msw,
 * and the earlier mirror file is the output of the real renderer.
 */

const server = useMswServer()
const SUMMARY =
  "- P1: `canAccessStorage()` throws when `window.localStorage` is denied (`packages/framework/esm-utils/src/storage.ts`, line 11)."

/** The bodies of the model requests. */
let requests: string[]

beforeEach(() => {
  vi.stubEnv("MODEL_PROVIDER", "openai-like")
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-key")
  vi.stubEnv("MODEL_PROVIDER_URL", "https://models.test/v1")
  vi.stubEnv("MODEL_FAST_NAME", "fast?reasoning.effort=high")
  requests = []
  modelAnswers(SUMMARY)
})
afterEach(() => vi.unstubAllEnvs())

function modelAnswers(content: string | null) {
  server.use(
    http.post(
      "https://models.test/v1/chat/completions",
      async ({ request }) => {
        requests.push(await request.text())
        return content === null
          ? HttpResponse.json({ error: { message: "bad" } }, { status: 400 })
          : HttpResponse.json({
              id: "reply",
              model: "fast",
              choices: [
                {
                  message: { role: "assistant", content },
                  finish_reason: "stop",
                },
              ],
            })
      },
    ),
  )
}

const snapshot = (
  body: string,
  type: "bot" | "human" = "bot",
): GithubPullRequestSnapshot => ({
  id: 987654,
  number: 42,
  repository: "acme/api",
  url: "https://github.com/acme/api/pull/42",
  title: "Add storage tests",
  body: "",
  state: "closed",
  merged: true,
  draft: false,
  author: { login: "alice", type: "human" },
  base: { ref: "main", sha: "aaa1111" },
  head: { ref: "tests", sha: "bbb2222" },
  reviewDecision: null,
  labels: [],
  requestedReviewers: [],
  createdAt: "2026-03-01T10:00:00Z",
  updatedAt: "2026-03-02T11:00:00Z",
  mergedAt: "2026-03-02T11:00:00Z",
  files: [],
  reviews: [],
  comments: [
    {
      id: 11,
      kind: "conversation",
      author: { login: "reviewer", type },
      body,
      createdAt: "2026-03-02T10:20:00Z",
    },
  ],
  requiredChecks: [],
})

/** Sync one pull request over `earlier`, the mirror files of the last sync. */
async function sync(
  pull: GithubPullRequestSnapshot,
  earlier = new Map<string, string>(),
) {
  // The mirror runs in a workflow, which has a logger.
  await withLogger(createLogger({}), () =>
    summarizeBotComments(
      [pull],
      async (paths) =>
        new Map([...earlier].filter(([path]) => paths.includes(path))),
    ),
  )
  return renderGithubPullRequest(pull)
}

it("summarizes a long review at low effort, and a later sync reuses the summary", async () => {
  const first = await sync(snapshot(comments.reviewSummary.body))
  expect(first.content).toContain(
    `${SUMMARY}\n\n[Original comment](https://github.com/acme/api/pull/42#issuecomment-11)`,
  )
  expect(requests).toHaveLength(1)
  expect(JSON.parse(requests[0] ?? "")).toMatchObject({
    model: "fast",
    reasoning_effort: "low",
  })
  expect(requests[0]).toContain(
    "Default localStorage getter errors escape canAccessStorage",
  )

  modelAnswers("- Another answer.")
  const earlier = new Map([[first.path, first.content]])
  const again = await sync(snapshot(comments.reviewSummary.body), earlier)
  expect(again.content).toBe(first.content)
  expect(requests).toHaveLength(1)

  // An edited comment is another text, so the model reads it.
  const edited = await sync(
    snapshot(`${comments.reviewSummary.body}\n\nP1 **A new finding**`),
    earlier,
  )
  expect(edited.content).toContain("- Another answer.")
  expect(requests).toHaveLength(2)
})

it("calls no model for a comment that the deterministic pass reduces, or for a human comment", async () => {
  await sync(snapshot(comments.sizeLargeChange.body))
  await sync(snapshot(comments.reviewSummary.body, "human"))
  expect(requests).toHaveLength(0)
})

it("limits the model input by bytes, and keeps the failure at the end of a long log", async () => {
  const log = Array.from({ length: 2_000 }, (_, i) => `step ${i} compiled`)
  const { content } = await sync(
    snapshot(
      [...log, "FAILED checkout.test.ts: expected 200, got 500"].join("\n"),
    ),
  )
  expect(content).toContain(SUMMARY)
  expect(Buffer.byteLength(requests[0] ?? "")).toBeLessThan(22_000)
  expect(requests[0]).toContain("FAILED checkout.test.ts")
  expect(requests[0]).toContain("step 0 compiled")
  expect(requests[0]).not.toContain("step 1999 compiled")
})

it("keeps the reduced text in full when the model fails", async () => {
  modelAnswers(null)
  const { content } = await sync(snapshot(comments.reviewSummary.body))
  expect(content).toContain(
    "Default localStorage getter errors escape canAccessStorage",
  )
  expect(content).not.toContain("botSummaries")
})

it("keeps the reduced text in full with no model provider", async () => {
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "")
  const { content } = await sync(snapshot(comments.reviewSummary.body))
  expect(requests).toHaveLength(0)
  expect(content).toContain(
    "Default localStorage getter errors escape canAccessStorage",
  )
})
