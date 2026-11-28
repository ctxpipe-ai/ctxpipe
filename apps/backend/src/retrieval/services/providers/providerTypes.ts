import type { ModelParams } from "../modelParams.js"
import type { HostTextAdapter } from "./hostTextAdapter.js"

export type ModelProviderKind =
  | "openai-like"
  | "openrouter"
  | "azure"
  | "bedrock"

export type ModelTier = "fast" | "medium" | "high"

/** HTTP transport for chat. */
export type OpenAiCompatibleFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export type ProviderCallEnv = Record<string, string | undefined>

/**
 * Uniform inputs for provider adapters. Tier builds `[primary, ...fallbacks]` in
 * central code; each adapter uses `models[0]` for chat.
 */
export type ProviderCallOpts = {
  models: string[]
  modelParams?: ModelParams
  apiKey: string
  env: ProviderCallEnv
  /** Passed into chat model constructors. */
  temperature?: number
  /** Legacy transport setting. Host calls always use a single response. */
  streaming?: boolean
  /** The generation span name of the call. */
  name?: string
  /** Name of the forced structured output tool. */
  outputName?: string
}

export type ProviderCallResult = {
  chat: HostTextAdapter
}
