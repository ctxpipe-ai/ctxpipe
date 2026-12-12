import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { z } from "zod"

import { judgeClaims } from "./judge.ts"
import { anthropicAnswer, openRouterAnswer } from "./model-host.fixture.ts"
import { openRouterJudge } from "./openrouter.ts"
import { loadTwin } from "./twin.ts"

/*
 * The claims rubric of the judge panel, with the model client of the
 * package against a fake OpenRouter (msw). A stand-in for the Kingfisher
 * binary finds no secret here; `scrub.test.ts` runs the real binary.
 */

const zulip = await loadTwin("zulip-v2")
const flink = await loadTwin("flink-v1")

const scrubber = join(
  mkdtempSync(join(tmpdir(), "orgbench-scrubber-")),
  "kingfisher",
)
writeFileSync(scrubber, "#!/bin/sh\ncat >/dev/null\n")
chmodSync(scrubber, 0o755)
beforeEach(() => void vi.stubEnv("ORGBENCH_SCRUBBER", scrubber))
afterEach(() => void vi.unstubAllEnvs())

/** The route of a Claude answer from Anthropic with the key of the account. */
const BYOK = {
  provider: "Anthropic",
  usage: {
    cost: 0.001,
    is_byok: true,
    cost_details: {
      upstream_inference_cost: 0.01,
      upstream_inference_prompt_cost: 0.006,
      upstream_inference_completions_cost: 0.004,
    },
  },
}

describe("the claims rubric of the judge panel", () => {
  const BASE = "https://openrouter.ai/api/v1"
  const bodies: string[] = []
  const providers: { model: string; provider: unknown }[] = []
  const verdicts: Record<string, string[]> = {
    "anthropic/claude-sonnet-5.5": ["full", "none"],
    "openai/gpt-6.1-terra": ["full", "partial"],
    "google/gemini-3.8-flash": ["partial", "partial"],
  }
  /** The provider of each Claude answer: Anthropic with the key of the account, unless a test changes it. */
  let claudeRoute: Record<string, unknown> = BYOK
  const server = setupServer(
    http.post(`${BASE}/chat/completions`, async ({ request }) => {
      const body = (await request.json()) as {
        model: string
        messages: { content: string }[]
        provider: unknown
      }
      providers.push({ model: body.model, provider: body.provider })
      bodies.push(body.messages[0]?.content ?? "")
      const support = verdicts[body.model] ?? []
      const claims = support.map((value, index) => ({
        claim: index + 1,
        support: value,
      }))
      return openRouterAnswer(
        JSON.stringify({ claims }),
        body.model.startsWith("anthropic/")
          ? claudeRoute
          : { usage: { cost: 0.001 } },
      )
    }),
  )
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
  afterEach(() => server.resetHandlers())
  afterAll(() => server.close())

  /** The judge with the client of the package, and a cap of `capUsd`. */
  const judge = (
    input: Omit<Parameters<typeof judgeClaims>[0], "model">,
    capUsd = 0.8,
    env: Record<string, string> = {},
  ) =>
    judgeClaims({
      ...input,
      model: openRouterJudge(
        {
          MODEL_PROVIDER_API_KEY: "fixture-only",
          MODEL_PROVIDER_ALLOWLIST: "azure,google-vertex",
          ...env,
        },
        capUsd,
      ).model,
    })

  it("scores each claim with the median of the panel, on a blinded answer", async () => {
    const result = await judge({
      twin: zulip,
      question: "Which discussion decided the setting?",
      claims: [
        "The api design channel decided it.",
        "It is a channel setting.",
      ],
      answer:
        "The ctxpipe tool mcp__ctxpipe__search_knowledge found /app/org/chat/zulip/378/2538271.md and /app/org/repos/zulip/zerver/models/streams.py.",
    })
    // Claim 1: full, full, partial → full. Claim 2: none, partial, partial → partial.
    expect(result.perClaim).toEqual([1, 0.5])
    expect(result.score).toBe(0.75)
    expect(bodies).toHaveLength(3)
    for (const body of bodies) {
      expect(body).toContain(
        "https://chat.zulip.org/#narrow/channel/378/near/2538271",
      )
      expect(body).toContain(
        "https://github.com/zulip/zulip/blob/f6470bb378888dc5f274aafd426ee79880550dc5/zerver/models/streams.py",
      )
      expect(body).not.toMatch(/ctxpipe|mcp__|\/app\/org/)
    }
  })

  it("tries a call again when its connection fails", async () => {
    bodies.length = 0
    // The first call of each model loses its connection, as an ECONNRESET.
    const failed = new Set<string>()
    server.use(
      http.post(`${BASE}/chat/completions`, async ({ request }) => {
        const { model } = (await request.clone().json()) as { model: string }
        if (failed.has(model)) return undefined
        failed.add(model)
        return HttpResponse.error()
      }),
    )
    const result = await judge({
      twin: zulip,
      question: "Which discussion decided the setting?",
      claims: [
        "The api design channel decided it.",
        "It is a channel setting.",
      ],
      answer: "The api design channel decided it.",
    })
    expect(result.perClaim).toEqual([1, 0.5])
    expect(bodies).toHaveLength(3)
  })

  it("blinds the arm tools: its chat links go to the realm, and its GitHub tools have no names", async () => {
    bodies.length = 0
    await judge({
      twin: zulip,
      question: "Which discussion decided the setting?",
      claims: [
        "The api design channel decided it.",
        "It is a channel setting.",
      ],
      answer:
        "search_issues and mcp__github__issue_read on github-snapshot found https://github.com/zulip/zulip/issues/24044, and http://zulip-snapshot/#narrow/channel/378/near/2538271 decided it.",
    })
    expect(bodies).toHaveLength(3)
    for (const body of bodies) {
      expect(body).toContain(
        "https://chat.zulip.org/#narrow/channel/378/near/2538271",
      )
      expect(body).toContain("https://github.com/zulip/zulip/issues/24044")
      expect(body).not.toMatch(/snapshot|search_issues|issue_read|mcp__/)
    }
  })

  it("blinds the Flink arms: the mirrors and the source twin give vendor URLs, and the Atlassian tools have no names", async () => {
    bodies.length = 0
    await judge({
      twin: flink,
      question: "Why does the hint fire early?",
      claims: ["The FLIP decided it.", "The issue tracks it."],
      answer: [
        "jira_get_issue and mcp__atlassian__confluence_search found https://linear.app/flink/issue/FLINK-31234/late-barrier,",
        "/app/linear/teams/FLINK/issues/flink-31235--17654322.md,",
        "confluence/FLINK/page--65145551/flip-901-early-fire--123456789.md,",
        "http://atlassian-snapshot/confluence/spaces/FLINK/pages/123456789 and",
        "http://lists-snapshot/api/thread.lua?id=abc123.",
      ].join(" "),
    })
    expect(bodies).toHaveLength(3)
    for (const body of bodies) {
      for (const url of [
        "https://issues.apache.org/jira/browse/FLINK-31234",
        "https://issues.apache.org/jira/browse/FLINK-31235",
        "https://cwiki.apache.org/confluence/pages/viewpage.action?pageId=123456789",
        "https://cwiki.apache.org/confluence/spaces/FLINK/pages/123456789",
        "https://lists.apache.org/api/thread.lua?id=abc123",
      ])
        expect(body).toContain(url)
      expect(body).not.toMatch(
        /linear|snapshot|jira_get_issue|confluence_search|mcp__/,
      )
    }
  })

  it("gives an empty answer no score with no call", async () => {
    bodies.length = 0
    const result = await judge({
      twin: zulip,
      question: "Why?",
      claims: ["A fact."],
      answer: "  ",
    })
    expect(result).toEqual({ score: 0, perClaim: [0] })
    expect(bodies).toHaveLength(0)
  })

  it("sends the Claude judge only to Anthropic, and fails a Claude answer that did not use the BYOK key", async () => {
    const ask = () =>
      judge({
        twin: zulip,
        question: "Why?",
        claims: ["A fact."],
        answer: "It is so.",
      })
    providers.length = 0
    await ask()
    expect(
      providers.find((p) => p.model.startsWith("anthropic/"))?.provider,
    ).toEqual({
      data_collection: "deny",
      order: ["anthropic"],
      allow_fallbacks: false,
    })
    expect(
      providers.find((p) => p.model.startsWith("openai/"))?.provider,
    ).toEqual({
      data_collection: "deny",
      zdr: true,
      only: ["azure", "google-vertex"],
    })
    try {
      // The account key of OpenRouter answered, or another provider.
      claudeRoute = { provider: "Anthropic", usage: { is_byok: false } }
      await expect(ask()).rejects.toThrow(
        /without the Anthropic key of the account \(BYOK\)/,
      )
      claudeRoute = { provider: "Google", usage: { is_byok: true } }
      await expect(ask()).rejects.toThrow(/answered from Google/)
    } finally {
      claudeRoute = BYOK
    }
  })

  it("sends the Claude judge to the API of Anthropic with a direct key, and the other judges to OpenRouter", async () => {
    const asked: { key: string | null; body: Record<string, unknown> }[] = []
    server.use(
      http.post(
        "https://api.anthropic.com/v1/messages",
        async ({ request }) => {
          asked.push({
            key: request.headers.get("x-api-key"),
            body: (await request.json()) as Record<string, unknown>,
          })
          return anthropicAnswer(
            JSON.stringify({ claims: [{ claim: 1, support: "full" }] }),
          )
        },
      ),
    )
    providers.length = 0
    const result = await judge(
      { twin: zulip, question: "Why?", claims: ["A fact."], answer: "So." },
      0.8,
      { ANTHROPIC_API_KEY: "direct-key" },
    )
    expect(result.perClaim).toEqual([1])
    expect(providers.map((p) => p.model)).toEqual([
      "openai/gpt-6.1-terra",
      "google/gemini-3.8-flash",
    ])
    expect(asked).toHaveLength(1)
    expect(asked[0]?.key).toBe("direct-key")
    expect(asked[0]?.body.model).toBe("claude-sonnet-5-5")
    // Structured outputs, and no forced tool: Sonnet 5.5 refuses one. They
    // also refuse `minimum` and `maximum` as a key of the schema.
    expect(asked[0]?.body).not.toHaveProperty("tool_choice")
    const format = JSON.stringify(asked[0]?.body.output_config)
    expect(format).toContain('{"format":{"type":"json_schema"')
    expect(format).not.toMatch(/"(minimum|maximum|\$schema)"/)
  })

  it("counts no spend for a refused call, and the reserve for an answer with no cost", async () => {
    const spend = async (
      url: string,
      reply: () => Response,
      env: Record<string, string> = {},
    ) => {
      server.use(http.post(url, reply))
      const client = openRouterJudge(
        {
          MODEL_PROVIDER_API_KEY: "fixture-only",
          MODEL_PROVIDER_ALLOWLIST: "azure",
          ...env,
        },
        0.8,
      )
      await expect(
        client.model.askJson({
          model: "anthropic/claude-sonnet-5.5",
          content: "So.",
          schema: z.object({}),
          name: "test",
        }),
      ).rejects.toThrow()
      return client.spentUsd()
    }
    const refused = () => new HttpResponse(null, { status: 402 })
    const chat = `${BASE}/chat/completions`
    expect(await spend(chat, refused)).toBe(0)
    expect(await spend(chat, () => HttpResponse.json({ choices: [] }))).toBe(
      0.25,
    )
    expect(
      await spend("https://api.anthropic.com/v1/messages", refused, {
        ANTHROPIC_API_KEY: "direct-key",
      }),
    ).toBe(0)
  })

  it("stops before a call that could pass the spend cap", async () => {
    bodies.length = 0
    await expect(
      judge(
        { twin: zulip, question: "Why?", claims: ["A fact."], answer: "So." },
        0.255,
      ),
    ).rejects.toThrow(/spend cap/)
    expect(bodies).toHaveLength(1)
  })
})
