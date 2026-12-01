import { spawnSync } from "node:child_process"

import {
  CreateSecretCommand,
  DeleteSecretCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager"

import { errorName } from "../aws"

/*
 * The key of the decision calls of the knowledge plane: Bedrock has no
 * decision model, so these calls go to OpenRouter. The run reads the key
 * from one macOS login keychain item, only to write one Secrets Manager
 * secret of the run, and it never prints or logs it. The teardown deletes
 * the secret.
 */

/** The login keychain item that holds the OpenRouter key. */
const DECISION_KEY_ITEM = "factory-model-provider"

/** Writes the key into the new secret `name` with the run's tag; returns its ARN. */
export async function createDecisionKeySecret(
  secrets: SecretsManagerClient,
  name: string,
  tag: { key: string; value: string },
): Promise<string | undefined> {
  const out = spawnSync(
    "security",
    ["find-generic-password", "-s", DECISION_KEY_ITEM, "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  )
  const key = out.stdout.trim()
  if (out.status !== 0 || !key)
    throw new Error(`The login keychain has no item ${DECISION_KEY_ITEM}.`)
  const created = await secrets.send(
    new CreateSecretCommand({
      Name: name,
      SecretString: key,
      Tags: [{ Key: tag.key, Value: tag.value }],
    }),
  )
  return created.ARN
}

/** Deletes the secret at once, with no recovery window; a missing secret is fine. */
export async function deleteDecisionKeySecret(
  secrets: SecretsManagerClient,
  arn: string,
): Promise<void> {
  await secrets
    .send(
      new DeleteSecretCommand({
        SecretId: arn,
        ForceDeleteWithoutRecovery: true,
      }),
    )
    .catch((error) => {
      if (errorName(error) !== "ResourceNotFoundException") throw error
    })
}
