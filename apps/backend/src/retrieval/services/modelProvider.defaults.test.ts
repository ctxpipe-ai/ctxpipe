import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { workspaceChatOpenCodeContract } from "../../domain/workspaces/workspace-chat-opencode-contract.js"
import { decisionModelSettings, JEV_MODEL } from "../jev/decision-model.js"
import { modelCallSettings, modelProviderConfigured } from "./modelProvider.js"

// CTX-2079: ctxpipe uses OpenRouter for its hosted service, and it does not
// push OpenRouter to self-hosters. Only model settings that choose OpenRouter
// get the OpenRouter defaults. Each other install sets its own models.

const MODEL_SETTINGS = [
  "MODEL_PROVIDER",
  "MODEL_PROVIDER_URL",
  "MODEL_PROVIDER_API_KEY",
  "MODEL_FAST_NAME",
  "MODEL_MEDIUM_NAME",
  "MODEL_HIGH_NAME",
  "MODEL_BEDROCK_AWS_REGION",
  "MODEL_PROVIDER_ALLOWLIST",
  "DECISION_MODEL_PROVIDER",
  "DECISION_MODEL_NAME",
  "DECISION_MODEL_URL",
  "DECISION_MODEL_API_KEY",
]

beforeEach(() => {
  for (const name of MODEL_SETTINGS) vi.stubEnv(name, "")
})
afterEach(() => vi.unstubAllEnvs())

describe("the tier model settings", () => {
  it("need a MODEL_PROVIDER: none is the default", () => {
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-key")
    expect(modelProviderConfigured()).toBe(false)
    expect(() => modelCallSettings("fast")).toThrow(/MODEL_PROVIDER/)
  })

  it("need a MODEL_PROVIDER_URL for openai-like: it has no default URL", () => {
    vi.stubEnv("MODEL_PROVIDER", "openai-like")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-key")
    vi.stubEnv("MODEL_FAST_NAME", "gpt-fixture")
    expect(modelProviderConfigured()).toBe(false)
    expect(() => modelCallSettings("fast")).toThrow(/MODEL_PROVIDER_URL/)
  })

  it("need MODEL_FAST_NAME for a provider that is not OpenRouter or Bedrock", () => {
    vi.stubEnv("MODEL_PROVIDER", "openai-like")
    vi.stubEnv("MODEL_PROVIDER_URL", "https://api.openai.test/v1")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-key")
    expect(modelProviderConfigured()).toBe(false)
    expect(() => modelCallSettings("fast")).toThrow(/MODEL_FAST_NAME/)
  })

  it("use the fast model for an unset medium and high tier on another provider", () => {
    vi.stubEnv("MODEL_PROVIDER", "openai-like")
    vi.stubEnv("MODEL_PROVIDER_URL", "https://api.openai.test/v1")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-key")
    vi.stubEnv("MODEL_FAST_NAME", "gpt-fixture")
    expect(modelCallSettings("high").callOpts.models).toEqual(["gpt-fixture"])
  })

  it("keep the OpenRouter tier models when the settings choose OpenRouter (hosted)", () => {
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-key")
    expect(modelCallSettings("fast").callOpts.models).toEqual([
      "openai/gpt-6-luna",
    ])
    expect(modelCallSettings("fast").callOpts.modelParams).toMatchObject({
      reasoning: { effort: "high" },
    })
  })

  it("keep the Bedrock default on Bedrock", () => {
    vi.stubEnv("MODEL_PROVIDER", "bedrock")
    vi.stubEnv("MODEL_BEDROCK_AWS_REGION", "us-east-1")
    expect(modelCallSettings("medium").callOpts.models).toEqual([
      "openai.gpt-oss-120b-1:0",
    ])
  })
})

describe("Workspace chat", () => {
  it("names the missing setting instead of a call to OpenRouter", () => {
    expect(workspaceChatOpenCodeContract({})).toMatchObject({
      ok: false,
      reason: "unsupported_provider",
    })
    expect(
      workspaceChatOpenCodeContract({
        MODEL_PROVIDER: "openai-like",
        MODEL_PROVIDER_API_KEY: "fixture-key",
        MODEL_FAST_NAME: "gpt-fixture",
      }),
    ).toMatchObject({ ok: false, reason: "missing_provider_url" })
    expect(
      workspaceChatOpenCodeContract({
        MODEL_PROVIDER: "openai-like",
        MODEL_PROVIDER_URL: "https://api.openai.test/v1",
        MODEL_PROVIDER_API_KEY: "fixture-key",
      }),
    ).toMatchObject({ ok: false, reason: "missing_model_name" })
  })
})

describe("the decision model", () => {
  it("is Jev only when the model settings choose OpenRouter", () => {
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-key")
    expect(decisionModelSettings()).toMatchObject({
      provider: "openrouter",
      model: JEV_MODEL,
    })
  })

  it("has no default on another provider, also with a decision key", () => {
    vi.stubEnv("MODEL_PROVIDER", "openai-like")
    vi.stubEnv("MODEL_PROVIDER_URL", "https://api.openai.test/v1")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-key")
    vi.stubEnv("DECISION_MODEL_API_KEY", "decision-key")
    expect(decisionModelSettings()).toBeNull()
    vi.stubEnv("DECISION_MODEL_PROVIDER", "openai")
    expect(decisionModelSettings()).toMatchObject({ provider: "openai" })
  })
})
