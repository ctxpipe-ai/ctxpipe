#!/usr/bin/env node
import { CtxPipe, type CtxPipeProps, type CtxPipeSize } from "@ctxpipe/aws-cdk"
import * as cdk from "aws-cdk-lib"

const app = new cdk.App()

const stackName =
  (app.node.tryGetContext("stackName") as string | undefined) ??
  "CtxpipeSelfHostE2E"

const ctx = (key: string): unknown => app.node.tryGetContext(key)
const sizeContext = ctx("size")
const size =
  typeof sizeContext === "string" && sizeContext.length > 0
    ? (sizeContext as CtxPipeSize)
    : undefined

const models = {
  fast: String(ctx("modelFast") ?? ""),
  medium: String(ctx("modelMedium") ?? ""),
  high: String(ctx("modelHigh") ?? ""),
  embedding: String(ctx("modelEmbedding") ?? ""),
}
// With `modelBaseUrl`, an OpenAI-compatible provider (for example OpenRouter)
// whose key is in the Secrets Manager secret `modelApiKeySecretArn`.
// Without it, Bedrock through the task role.
const modelBaseUrl = ctx("modelBaseUrl")
const modelProvider: CtxPipeProps["modelProvider"] =
  typeof modelBaseUrl === "string" && modelBaseUrl.length > 0
    ? {
        kind: "openai-like",
        baseUrl: modelBaseUrl,
        apiKey: cdk.SecretValue.secretsManager(
          String(ctx("modelApiKeySecretArn") ?? ""),
        ),
        models,
      }
    : { kind: "bedrock", models }

const ctxPipeProps: CtxPipeProps = {
  size,
  modelProvider,
  customDomain: {
    domainName: String(ctx("domainName") ?? ""),
    hostedZoneId: String(ctx("hostedZoneId") ?? ""),
  },
}

/** `CtxPipe` is a construct; AWS resources must live under a {@link cdk.Stack}. */
const stack = new cdk.Stack(app, stackName, {
  stackName,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
})

new CtxPipe(stack, "CtxPipe", ctxPipeProps)
