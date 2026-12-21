// The files of the CDK app that `ctxpipe aws init` writes. The app reads
// ctxpipe.aws.json and makes one CtxPipe. It makes no CDK lookup, so
// `cdk synth` needs no AWS call.

import { appConfigFile } from "./app-config.js"

export const appTs = `#!/usr/bin/env node
// Made by \`ctxpipe aws init\`. Edit ${appConfigFile}, not this file.
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

import { CtxPipe } from "@ctxpipe/aws-cdk"
import * as cdk from "aws-cdk-lib"
import * as acm from "aws-cdk-lib/aws-certificatemanager"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as route53 from "aws-cdk-lib/aws-route53"

const config = JSON.parse(
  readFileSync(new URL("../${appConfigFile}", import.meta.url), "utf8"),
)
// A CloudFormation dynamic reference would put a secret where a plain
// setting goes, for example into the task environment. The check reads the
// parsed values, so a JSON escape cannot hide one.
if (JSON.stringify(config).includes("{{resolve:"))
  throw new Error("${appConfigFile} must not hold a CloudFormation dynamic reference ({{resolve:...}}).")

const app = new cdk.App()
const stack = new cdk.Stack(app, config.stackName, {
  stackName: config.stackName,
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: config.region },
})

// The VPC of --vpc-id, from the ids that init read: no lookup at synth.
const network = config.network
const subnets = (kind, list) => ({
  subnets: list.map((subnet) =>
    ec2.Subnet.fromSubnetAttributes(stack, \`\${kind}\${subnet.id}\`, {
      subnetId: subnet.id,
      availabilityZone: subnet.availabilityZone,
      routeTableId: subnet.routeTableId,
      ipv4CidrBlock: subnet.cidr,
    }),
  ),
})

// The secret of the decision-model key, for the provider and the endpoint
// (the same name as decisionKeySecretName() of the ctxpipe CLI). A change of
// the provider or the base URL thus needs a new secret: the key of one
// endpoint never goes to another.
const decision = config.decisionModel
const endpointHash = decision.baseUrl
  ? \`-\${createHash("sha256").update(decision.baseUrl).digest("hex").slice(0, 32)}\`
  : ""
const decisionKeySecret = \`ctxpipe/\${config.stackName}/decision-model-api-key/\${decision.provider}\${endpointHash}\`

new CtxPipe(stack, "CtxPipe", {
  size: config.size,
  customDomain: {
    domainName: config.domain,
    // With no hosted zone, the DNS is external: the DNS admin adds the
    // records of the output DnsRecords.
    ...(config.hostedZoneId && {
      hostedZone: route53.HostedZone.fromHostedZoneAttributes(stack, "Zone", {
        hostedZoneId: config.hostedZoneId,
        zoneName: config.hostedZoneName,
      }),
    }),
    ...(config.certificateArn && {
      certificate: acm.Certificate.fromCertificateArn(
        stack,
        "Certificate",
        config.certificateArn,
      ),
    }),
  },
  ...(network && {
    network: {
      vpc: ec2.Vpc.fromVpcAttributes(stack, "Vpc", {
        vpcId: network.vpcId,
        vpcCidrBlock: network.vpcCidr,
        availabilityZones: [
          ...new Set(
            [...network.publicSubnets, ...network.privateSubnets].map(
              (subnet) => subnet.availabilityZone,
            ),
          ),
        ],
      }),
      publicSubnets: subnets("Public", network.publicSubnets),
      privateSubnets: subnets("Private", network.privateSubnets),
    },
  }),
  ...(config.allowedCidrs && {
    loadBalancer: { allowedCidrs: config.allowedCidrs },
  }),
  // The default Bedrock models are models that a new AWS account can call.
  modelProvider: { kind: "bedrock" },
  // The decision model of the knowledge plane, as chosen at init. The key is
  // in decisionKeySecret, which the person fills (ctxpipe aws doctor).
  decisionModel: {
    provider: config.decisionModel.provider,
    model: config.decisionModel.model,
    baseUrl: config.decisionModel.baseUrl,
    apiKey: cdk.SecretValue.secretsManager(decisionKeySecret),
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
