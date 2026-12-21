import { initLogger } from "evlog"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import {
  checkKnowledgePlaneModelSettings,
  checkModelSettings,
} from "./model-settings.js"

const events: Record<string, unknown>[] = []

beforeEach(() => {
  events.length = 0
  initLogger({
    env: { service: "ctxpipe-backend", environment: "test" },
    pretty: false,
    drain: (ctx) => {
      events.push(ctx.event)
    },
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  initLogger({ enabled: false, env: { service: "ctxpipe-backend-test" } })
})

it.each([
  ["openrouter", { MODEL_PROVIDER: "openrouter", MODEL_PROVIDER_URL: "" }],
  [
    "openai-like, OpenRouter URL",
    {
      MODEL_PROVIDER: "openai-like",
      MODEL_PROVIDER_URL: "https://openrouter.ai/api/v1",
    },
  ],
  [
    "openrouter, and a Gemini decision model with its key",
    {
      MODEL_PROVIDER: "openrouter",
      MODEL_PROVIDER_URL: "",
      DECISION_MODEL_PROVIDER: "gemini",
      DECISION_MODEL_API_KEY: "decision-key",
    },
  ],
  [
    "an allowlist with the provider of Jev",
    {
      MODEL_PROVIDER: "openrouter",
      MODEL_PROVIDER_ALLOWLIST: "azure,typesafe",
    },
  ],
  [
    "Bedrock with a region, and a Gemini decision model",
    {
      MODEL_PROVIDER: "bedrock",
      MODEL_BEDROCK_AWS_REGION: "us-east-1",
      DECISION_MODEL_PROVIDER: "gemini",
      DECISION_MODEL_API_KEY: "decision-key",
    },
  ],
  [
    "an OpenAI-compatible API, and an OpenAI decision model",
    {
      MODEL_PROVIDER: "openai-like",
      MODEL_PROVIDER_URL: "https://api.openai.com/v1",
      DECISION_MODEL_PROVIDER: "openai",
      DECISION_MODEL_API_KEY: "decision-key",
    },
  ],
  [
    "an allowlist without the provider of Jev, and a Gemini decision model",
    {
      MODEL_PROVIDER: "openrouter",
      MODEL_PROVIDER_ALLOWLIST: "azure,google-vertex",
      DECISION_MODEL_PROVIDER: "gemini",
      DECISION_MODEL_API_KEY: "decision-key",
    },
  ],
])("logs nothing with %s and a key", (_name, env) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key")
  checkKnowledgePlaneModelSettings()
  expect(events).toEqual([])
})

it.each([
  ["bedrock", { MODEL_PROVIDER: "bedrock", MODEL_PROVIDER_API_KEY: "" }],
  ["azure", { MODEL_PROVIDER: "azure", MODEL_PROVIDER_API_KEY: "test-key" }],
  ["no key", { MODEL_PROVIDER: "openrouter", MODEL_PROVIDER_API_KEY: "" }],
  // No provider and no URL is the default (CTX-2079).
  [
    "no MODEL_PROVIDER",
    { MODEL_PROVIDER: "", MODEL_PROVIDER_API_KEY: "test-key" },
  ],
  [
    "openai-like, no URL",
    {
      MODEL_PROVIDER: "openai-like",
      MODEL_PROVIDER_URL: "",
      MODEL_PROVIDER_API_KEY: "test-key",
    },
  ],
  [
    "openai-like, another API",
    {
      MODEL_PROVIDER: "openai-like",
      MODEL_PROVIDER_URL: "https://api.openai.com/v1",
      MODEL_PROVIDER_API_KEY: "test-key",
    },
  ],
  [
    "openrouter, and an OpenAI decision model with no key",
    {
      MODEL_PROVIDER: "openrouter",
      MODEL_PROVIDER_API_KEY: "test-key",
      DECISION_MODEL_PROVIDER: "openai",
    },
  ],
  [
    "an allowlist without the provider of Jev",
    {
      MODEL_PROVIDER: "openrouter",
      MODEL_PROVIDER_API_KEY: "test-key",
      MODEL_PROVIDER_ALLOWLIST: "azure,google-vertex",
    },
  ],
])("logs one error with %s, and no key in it", (_name, env) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  checkKnowledgePlaneModelSettings()
  expect(events).toEqual([
    expect.objectContaining({
      level: "error",
      step: "knowledge_plane.model_settings",
    }),
  ])
  expect(JSON.stringify(events)).not.toContain("test-key")
})

// CTX-2079: no model setting has a default that points at a provider.
it.each<[string, Record<string, string>, string[]]>([
  ["no MODEL_PROVIDER", { MODEL_PROVIDER: "" }, ["MODEL_PROVIDER"]],
  [
    "openai-like with no URL and no fast model",
    {
      MODEL_PROVIDER: "openai-like",
      MODEL_PROVIDER_URL: "",
      MODEL_FAST_NAME: "",
    },
    ["MODEL_PROVIDER_URL", "MODEL_FAST_NAME"],
  ],
])(
  "logs the missing model settings at start with %s",
  (_name, env, missing) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    checkModelSettings()
    expect(events).toEqual([
      expect.objectContaining({ step: "model_settings.missing", missing }),
    ])
  },
)

it.each([
  ["openrouter", { MODEL_PROVIDER: "openrouter" }],
  ["bedrock", { MODEL_PROVIDER: "bedrock" }],
])("logs nothing at start with %s and no model names", (_name, env) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  vi.stubEnv("MODEL_FAST_NAME", "")
  checkModelSettings()
  expect(events).toEqual([])
})
