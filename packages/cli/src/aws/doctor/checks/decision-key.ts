// `decision.key`: the key of the decision model, of the provider that the
// user chose at init. A Bedrock install has no decision model, so the
// knowledge plane needs this key. Doctor never prints or logs the key.

import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager"

import {
  type DecisionProvider,
  decisionKeyAdvice,
  decisionKeyEnv,
  decisionKeySecretName,
} from "../../app-config.js"
import type { CheckResult } from "../../result.js"
import { type DoctorContext, errorName, isAccessDenied } from "../context.js"

const ID = "decision.key"

/**
 * Tests the key of `provider`. When the provider is OpenRouter, it makes
 * one call with the key that costs nothing: OpenRouter's key endpoint
 * answers 401 for a key that is not valid, and gives the credit that is
 * left. Doctor does not test a key of another provider. Each detail is
 * fixed text, never an error message, because an error about a request can
 * hold the key.
 */
async function testKey(
  key: string,
  provider: DecisionProvider | undefined,
): Promise<{ status: "pass" | "warn" | "needs_person"; detail: string }> {
  // Only printable ASCII can go into an HTTP header.
  if (!/^[\x21-\x7e]+$/.test(key))
    return {
      status: "needs_person",
      detail: "The key has characters that a key cannot have.",
    }
  if (provider !== "openrouter")
    return {
      status: "pass",
      detail: `The key is there. Not tested: doctor tests a key only when the decision provider is OpenRouter${provider ? `, and it is ${provider}` : ""}.`,
    }
  let response: Response
  try {
    response = await fetch("https://openrouter.ai/api/v1/key", {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    return { status: "warn", detail: "Not tested: OpenRouter did not answer." }
  }
  if (response.status === 401 || response.status === 403)
    return {
      status: "needs_person",
      detail: "OpenRouter does not accept the key.",
    }
  if (!response.ok)
    return {
      status: "warn",
      detail: `Not tested: OpenRouter answered ${response.status}.`,
    }
  const body = (await response.json().catch(() => ({}))) as {
    data?: { limit_remaining?: number | null }
  }
  const left = body.data?.limit_remaining
  if (typeof left === "number" && left <= 0)
    return {
      status: "needs_person",
      detail: "The OpenRouter key has no credit left.",
    }
  return {
    status: "pass",
    detail: `OpenRouter accepts the key${typeof left === "number" ? ` ($${left.toFixed(2)} of credit left)` : ""}.`,
  }
}

/** The key, from a plain secret or a JSON secret with `API_KEY`. */
function keyOf(secret: string): string {
  try {
    const parsed = JSON.parse(secret) as { API_KEY?: unknown }
    if (typeof parsed.API_KEY === "string") return parsed.API_KEY
  } catch {
    // A plain string secret.
  }
  return secret.trim()
}

export async function checkDecisionKey(
  context: DoctorContext,
): Promise<CheckResult> {
  const secretName = decisionKeySecretName(context.settings.stackName)
  const provider = context.settings.app?.config.decisionModel.provider
  const client = new SecretsManagerClient(context.aws())
  const fix = {
    say: `ctxpipe on AWS needs an API key for its decision model. ${decisionKeyAdvice(secretName)}`,
    ...(provider === "openrouter"
      ? { url: "https://openrouter.ai/settings/keys" }
      : {}),
    wait: "minutes",
  }
  const needsPerson = (detail: string): CheckResult => ({
    id: ID,
    status: "needs_person",
    detail,
    fix,
  })

  let secret: "there" | "missing" | "unknown"
  try {
    await client.send(new DescribeSecretCommand({ SecretId: secretName }))
    secret = "there"
  } catch (error) {
    if (errorName(error) === "ResourceNotFoundException") secret = "missing"
    else if (isAccessDenied(error)) secret = "unknown"
    else throw error
  }

  if (secret === "there") {
    let value: string | undefined
    try {
      value = (
        await client.send(new GetSecretValueCommand({ SecretId: secretName }))
      ).SecretString
    } catch (error) {
      if (!isAccessDenied(error)) throw error
      return {
        id: ID,
        status: "warn",
        detail: `The secret ${secretName} is there. Not tested: the AWS credentials may not read it.`,
      }
    }
    const tested = await testKey(keyOf(value ?? ""), provider)
    const detail = `The secret ${secretName}: ${tested.detail}`
    return tested.status === "needs_person"
      ? needsPerson(detail)
      : { id: ID, status: tested.status, detail }
  }

  const envKey = process.env[decisionKeyEnv]?.trim()
  if (!envKey) {
    if (secret === "unknown")
      return {
        id: ID,
        status: "warn",
        detail: `Not tested: the AWS credentials may not read the secret ${secretName}, and ${decisionKeyEnv} is not set.`,
      }
    return needsPerson(
      `Neither the secret ${secretName} nor ${decisionKeyEnv} is there.`,
    )
  }
  const tested = await testKey(envKey, provider)
  if (tested.status === "needs_person")
    return needsPerson(`${decisionKeyEnv}: ${tested.detail}`)
  return {
    id: ID,
    status: "warn",
    detail: `${decisionKeyEnv} is set. ${tested.detail}`,
    fix: {
      say: `\`ctxpipe aws deploy\` copies ${decisionKeyEnv} into the secret ${secretName} after your approval.`,
      byDeploy: true,
    },
  }
}
