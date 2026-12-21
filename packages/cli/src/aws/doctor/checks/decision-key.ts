// `decision.key`: the key of the decision model, of the provider that the
// user chose at init. A Bedrock install has no decision model, so the
// knowledge plane needs this key. Doctor never prints or logs the key.

import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager"

import {
  type AppDecisionModel,
  decisionKeyAdvice,
  decisionKeyEnv,
  decisionEndpoint,
  decisionKeySecretName,
} from "../../app-config.js"
import type { CheckResult } from "../../result.js"
import { type DoctorContext, errorName, isAccessDenied } from "../context.js"

const ID = "decision.key"

/** True when the key goes to the public OpenRouter API, not to a gateway of the user. */
function onPublicOpenRouter(decision: AppDecisionModel): boolean {
  if (decision.provider !== "openrouter") return false
  if (!decision.baseUrl) return true
  try {
    return new URL(decision.baseUrl).origin === "https://openrouter.ai"
  } catch {
    return false
  }
}

/**
 * Tests the key of `decision`. When the key goes to the public OpenRouter
 * API, it makes one call with the key that costs nothing: OpenRouter's key
 * endpoint answers 401 for a key that is not valid, and gives the credit
 * that is left. Doctor does not test a key of another endpoint. Each detail
 * is fixed text, never an error message, because an error about a request
 * can hold the key.
 */
async function testKey(
  key: string,
  decision: AppDecisionModel,
): Promise<{ status: "pass" | "warn" | "needs_person"; detail: string }> {
  // Only printable ASCII can go into an HTTP header.
  if (!/^[\x21-\x7e]+$/.test(key))
    return {
      status: "needs_person",
      detail: "The key has characters that a key cannot have.",
    }
  if (!onPublicOpenRouter(decision))
    return { status: "pass", detail: "The key is there. Not tested." }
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

export async function checkDecisionKey(
  context: DoctorContext,
): Promise<CheckResult> {
  const decision = context.settings.app?.config.decisionModel
  if (!decision)
    return {
      id: ID,
      status: "skip",
      detail:
        "Runs after ctxpipe aws init: the key belongs to the decision provider of --decision-provider.",
    }
  const secretName = decision.apiKeySecret
  const client = new SecretsManagerClient(context.aws())
  const fix = {
    say: `ctxpipe on AWS needs an API key for its decision model. ${decisionKeyAdvice(secretName)}`,
    ...(onPublicOpenRouter(decision)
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

  // The secret holds the key of one endpoint. After an edit of
  // ctxpipe.aws.json, the key of the old endpoint must not go to the new one.
  if (decision.apiKeyEndpoint !== decisionEndpoint(decision))
    return needsPerson(
      `The secret ${secretName} holds the key of another decision provider or endpoint than ctxpipe.aws.json names. Run ctxpipe aws init again with the decision flags, so that the new endpoint gets its own secret and key.`,
    )

  // Doctor probes and deploy makes only the default secret of the endpoint,
  // never a secret that the config names.
  const ownSecret =
    secretName === decisionKeySecretName(context.settings.stackName, decision)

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
    // The app gives the whole secret as the key, so a JSON secret fails.
    const tested = ownSecret
      ? await testKey((value ?? "").trim(), decision)
      : { status: "pass" as const, detail: "The key is there. Not tested." }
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
  if (!ownSecret)
    return needsPerson(
      `The secret ${secretName} is not there. Put the key in it: deploy makes only the default secret.`,
    )
  const tested = await testKey(envKey, decision)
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
