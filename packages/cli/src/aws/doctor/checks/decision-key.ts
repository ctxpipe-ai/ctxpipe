// `decision.key`: the key of the decision model, of the provider that the
// user chose at init. A Bedrock install has no decision model, so the
// knowledge plane needs this key. Doctor never prints or logs the key, and
// it never sends it anywhere: it checks only that the key is there, as one
// plain line (CTX-2079).

import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager"

import {
  decisionKeyAdvice,
  decisionKeyEnv,
  decisionKeySecretName,
} from "../../app-config.js"
import type { CheckResult } from "../../result.js"
import { type DoctorContext, errorName, isAccessDenied } from "../context.js"

const ID = "decision.key"

/**
 * True for one plain API key. The app gives the whole secret to the
 * provider as the key, so a secret with more (for example a JSON object
 * with other credentials) must not be there.
 */
function isPlainKey(key: string): boolean {
  return /^[\x21-\x7e]+$/.test(key) && !/^[[{"]/.test(key)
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
  const secretName = decisionKeySecretName(context.settings.stackName, decision)
  const endpoint = `${decision.provider}${decision.baseUrl ? ` at ${decision.baseUrl}` : ""}`
  const client = new SecretsManagerClient(context.aws())
  const needsPerson = (detail: string): CheckResult => ({
    id: ID,
    status: "needs_person",
    detail,
    fix: {
      say: `ctxpipe on AWS needs an API key for its decision model. ${decisionKeyAdvice(secretName)}`,
      wait: "minutes",
    },
  })
  const notPlain = (value: string) =>
    value.trim() === ""
      ? "It is empty: put the key in it."
      : "It holds more than one plain API key: put only the key in it."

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
    // The app gives the value as it is, so a line break at the end is a
    // wrong key too.
    return isPlainKey(value ?? "")
      ? {
          id: ID,
          status: "pass",
          detail: `The secret ${secretName} holds a key. Doctor does not test it with the provider.`,
        }
      : needsPerson(`The secret ${secretName}: ${notPlain(value ?? "")}`)
  }

  const envKey = process.env[decisionKeyEnv]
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
  if (!isPlainKey(envKey))
    return needsPerson(`${decisionKeyEnv}: ${notPlain(envKey)}`)
  return {
    id: ID,
    status: "warn",
    detail: `${decisionKeyEnv} is set.`,
    fix: {
      // The person approves the provider and the endpoint that get the key.
      say: `\`ctxpipe aws deploy\` copies ${decisionKeyEnv} into the secret ${secretName} after your approval. The app then sends that key to the decision model of ${endpoint}: approve only if the key belongs there.`,
      byDeploy: true,
    },
  }
}
