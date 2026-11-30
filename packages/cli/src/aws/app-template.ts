// The files of the CDK app that `ctxpipe aws init` writes. The app reads
// ctxpipe.aws.json and makes one CtxPipe. It makes no CDK lookup, so
// `cdk synth` needs no AWS call.

import { appConfigFile } from "./app-config.js"

export const appTs = `#!/usr/bin/env node
// Made by \`ctxpipe aws init\`. Edit ${appConfigFile}, not this file.
import { readFileSync } from "node:fs"

import { CtxPipe } from "@ctxpipe/aws-cdk"
import * as cdk from "aws-cdk-lib"
import * as route53 from "aws-cdk-lib/aws-route53"

const config = JSON.parse(
  readFileSync(new URL("../${appConfigFile}", import.meta.url), "utf8"),
)

const app = new cdk.App()
const stack = new cdk.Stack(app, config.stackName, {
  stackName: config.stackName,
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: config.region },
})

new CtxPipe(stack, "CtxPipe", {
  size: config.size,
  customDomain: {
    domainName: config.domain,
    hostedZone: route53.HostedZone.fromHostedZoneAttributes(stack, "Zone", {
      hostedZoneId: config.hostedZoneId,
      zoneName: config.hostedZoneName,
    }),
  },
  // The default Bedrock models are models that a new AWS account can call.
  modelProvider: { kind: "bedrock" },
  // The decision model of the knowledge plane (Jev on OpenRouter). The key is
  // in Secrets Manager; \`ctxpipe aws deploy\` makes the secret from
  // OPENROUTER_API_KEY when it is not there.
  decisionModel: {
    provider: "openrouter",
    // The same name as decisionKeySecretName() of the ctxpipe CLI.
    apiKey: cdk.SecretValue.secretsManager(
      \`ctxpipe/\${config.stackName}/decision-model-api-key\`,
    ),
  },
})
`

export const cdkJson = `${JSON.stringify({ app: "npx tsx bin/app.ts" }, null, 2)}\n`

/**
 * The package.json of the app. It pins `@ctxpipe/aws-cdk` to one exact
 * version, and takes the aws-cdk-lib and constructs ranges of that version.
 */
export function packageJson(
  constructVersion: string,
  constructDependencies: Record<string, string>,
): string {
  const pkg = {
    name: "ctxpipe-aws",
    private: true,
    type: "module",
    dependencies: {
      "@ctxpipe/aws-cdk": constructVersion,
      "aws-cdk": "^2",
      "aws-cdk-lib": constructDependencies["aws-cdk-lib"] ?? "^2",
      constructs: constructDependencies.constructs ?? "^10",
      tsx: "^4",
    },
  }
  return `${JSON.stringify(pkg, null, 2)}\n`
}
