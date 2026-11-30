// The Bedrock checks: `bedrock.models` and `bedrock.quotas`.

import {
  BedrockRuntimeClient,
  ConverseCommand,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime"
import {
  paginateListServiceQuotas,
  type ServiceQuota,
  ServiceQuotasClient,
} from "@aws-sdk/client-service-quotas"
import { NodeHttpHandler } from "@smithy/node-http-handler"

import type { CheckResult, CheckStatus } from "../../result.js"
import { type DoctorContext, errorMessage, errorName } from "../context.js"
import type { DeploymentNeeds } from "../needs.js"

const isEmbedding = (modelId: string) => /embed/i.test(modelId)

/** One call to the model: at most one output token, or one short text. */
async function callModel(client: BedrockRuntimeClient, modelId: string) {
  if (!isEmbedding(modelId)) {
    await client.send(
      new ConverseCommand({
        modelId,
        messages: [{ role: "user", content: [{ text: "ok" }] }],
        inferenceConfig: { maxTokens: 1 },
      }),
    )
    return
  }
  const body = /titan/i.test(modelId)
    ? { inputText: "ok" }
    : { texts: ["ok"], input_type: "search_query" }
  await client.send(
    new InvokeModelCommand({
      modelId,
      contentType: "application/json",
      accept: "application/json",
      body: JSON.stringify(body),
    }),
  )
}

interface ModelOutcome {
  modelId: string
  status: CheckStatus
  detail: string
}

function outcomeOf(modelId: string, error: unknown): ModelOutcome {
  const name = errorName(error)
  const message = errorMessage(error)
  // A throttle or a quota error comes after the access check: the account
  // can call the model.
  if (/Throttling|ServiceQuotaExceeded/.test(name))
    return { modelId, status: "pass", detail: `answers (${name})` }
  if (/ServiceUnavailable|InternalServer|ModelNotReady/.test(name))
    return {
      modelId,
      status: "warn",
      detail: `not tested: Bedrock did not answer (${name})`,
    }
  if (/AccessDenied/.test(name)) {
    // The caller of doctor has no IAM permission for the call. The stack has
    // its own role, so that says nothing about the stack.
    if (
      /is not authorized to perform/.test(message) &&
      !/explicit deny/.test(message)
    )
      return {
        modelId,
        status: "warn",
        detail: `not tested: the AWS credentials may not call Bedrock (${message})`,
      }
    return {
      modelId,
      status: "needs_person",
      detail: `access denied: ${message}`,
    }
  }
  if (/Validation|ResourceNotFound/.test(name))
    return { modelId, status: "fail", detail: `not served here: ${message}` }
  return { modelId, status: "fail", detail: `${name || "error"}: ${message}` }
}

/**
 * One small call to each Bedrock model that the stack calls: each chat
 * tier, the embedding models and the image model.
 */
export async function checkBedrockModels(
  context: DoctorContext,
  needs: DeploymentNeeds,
): Promise<CheckResult> {
  const ids = needs.models.bedrockModelIds
  if (ids.length === 0)
    return {
      id: "bedrock.models",
      status: "skip",
      detail: "The install calls no Bedrock model.",
    }
  const region = needs.models.region ?? context.settings.region
  // HTTP/1.1, not the HTTP/2 default of the client: the two calls stream
  // nothing, and HTTP/1.1 is what a fake of the API answers in the tests.
  const client = new BedrockRuntimeClient({
    ...context.aws(region),
    requestHandler: new NodeHttpHandler(),
  })
  const outcomes = await Promise.all(
    ids.map((modelId) =>
      callModel(client, modelId).then(
        (): ModelOutcome => ({ modelId, status: "pass", detail: "answers" }),
        (error: unknown) => outcomeOf(modelId, error),
      ),
    ),
  )
  const worstFirst: CheckStatus[] = ["fail", "needs_person", "warn", "pass"]
  const status =
    worstFirst.find((candidate) =>
      outcomes.some((outcome) => outcome.status === candidate),
    ) ?? "pass"
  const detail = `Bedrock in ${region}: ${outcomes.map((outcome) => `${outcome.modelId} ${outcome.detail}`).join("; ")}.`
  const blocked = outcomes
    .filter((outcome) => outcome.status === status)
    .map((outcome) => outcome.modelId)
    .join(", ")
  if (status === "needs_person")
    return {
      id: "bedrock.models",
      status,
      detail,
      fix: {
        url: `https://${region}.console.aws.amazon.com/bedrock/home?region=${region}#/modelaccess`,
        say: `This AWS account may not call the Bedrock model ${blocked}. Ask AWS for access to it in the Bedrock console. When an "explicit deny" is in the error, the admin of your AWS Organization must allow it.`,
        wait: "minutes to days",
      },
    }
  if (status === "fail")
    return {
      id: "bedrock.models",
      status,
      detail,
      fix: {
        say: `Bedrock in ${region} does not serve ${blocked} for this account. Use a region that serves the default models of ctxpipe (for example us-east-1), or install a newer version of @ctxpipe/aws-cdk in the app folder, whose defaults this region serves.`,
      },
    }
  return { id: "bedrock.models", status, detail }
}

/** The prefix of a cross-Region inference profile, for example `us.`. */
const GEO_PREFIX = /^(us|eu|apac|global|us-gov|jp|au|ca)\./

/** Lower-case words, for example `cohere embed v4` for `Cohere Embed-V4`. */
const words = (text: string) =>
  text
    .replace(/[^a-z0-9]+/gi, " ")
    .toLowerCase()
    .trim()

/** The words of a model id, for example `cohere embed v4` for `us.cohere.embed-v4:0`. */
const modelWords = (modelId: string) =>
  words(modelId.replace(GEO_PREFIX, "").replace(/:\d+$/, ""))

/** Service Quotas of the embedding models: requests a minute. */
export async function checkBedrockQuotas(
  context: DoctorContext,
  needs: DeploymentNeeds,
): Promise<CheckResult> {
  const models = [
    ...new Set(
      [needs.models.embedding, needs.models.knowledgeEmbedding].filter(
        (id): id is string => !!id && needs.models.bedrockModelIds.includes(id),
      ),
    ),
  ]
  if (models.length === 0)
    return {
      id: "bedrock.quotas",
      status: "skip",
      detail: "The install calls no Bedrock embedding model.",
    }
  const region = needs.models.region ?? context.settings.region
  const client = new ServiceQuotasClient(context.aws(region))
  const quotas: ServiceQuota[] = []
  for await (const page of paginateListServiceQuotas(
    { client },
    { ServiceCode: "bedrock", MaxResults: 100 },
  ))
    quotas.push(...(page.Quotas ?? []))

  const findings = models.map((modelId) => {
    const crossRegion = GEO_PREFIX.test(modelId)
    const matching = quotas.filter((quota) => {
      const name = words(quota.QuotaName ?? "")
      return (
        name.includes(modelWords(modelId)) &&
        name.includes("requests per minute") &&
        name.includes(crossRegion ? "cross region" : "on demand")
      )
    })
    const perMinute = matching[0]?.Value
    return { modelId, perMinute }
  })
  const unknown = findings.filter((finding) => finding.perMinute === undefined)
  const known = findings.filter((finding) => finding.perMinute !== undefined)
  const slowest = Math.min(...known.map((finding) => finding.perMinute ?? 0))
  // The chunks of a mid-size repository, in the embedding requests of the
  // backend (96 texts each).
  const chunks = 10_000
  const minutes = Math.ceil(chunks / 96 / slowest)
  const quotaText = known
    .map(
      (finding) => `${finding.modelId}: ${finding.perMinute} requests a minute`,
    )
    .join("; ")
  if (unknown.length > 0)
    return {
      id: "bedrock.quotas",
      status: "warn",
      detail: `No requests-a-minute quota found for ${unknown.map((finding) => finding.modelId).join(", ")}${quotaText ? `; ${quotaText}` : ""}.`,
    }
  const increase = {
    url: `https://${region}.console.aws.amazon.com/servicequotas/home/services/bedrock/quotas`,
    wait: "hours to days",
  }
  if (slowest <= 0)
    return {
      id: "bedrock.quotas",
      status: "needs_person",
      detail: `${quotaText}: ctxpipe cannot make embeddings.`,
      fix: {
        ...increase,
        say: "The Bedrock embedding quota of this account is 0, so ctxpipe cannot index a repository. Ask AWS for a higher quota of the embedding model in Service Quotas.",
      },
    }
  const detail = `${quotaText}. The first index of a Workspace of ${chunks} chunks takes about ${minutes} minute${minutes === 1 ? "" : "s"}.`
  // A quota that makes the first index of a mid-size repository take more
  // than 5 minutes.
  if (minutes > 5)
    return {
      id: "bedrock.quotas",
      status: "warn",
      detail,
      fix: {
        ...increase,
        say: `The Bedrock embedding quota of this account is low, so the first index of a large repository is slow (about ${minutes} minutes for ${chunks} chunks). ctxpipe works; to make it faster, ask for a higher quota in Service Quotas.`,
      },
    }
  return { id: "bedrock.quotas", status: "pass", detail }
}
