// The files of the CDK app that `ctxpipe aws init` writes. The app reads
// ctxpipe.aws.json and makes one CtxPipe. It makes no CDK lookup, so
// `cdk synth` needs no AWS call.

import { appConfigFile } from "./app-config.js"

export const appTs = `#!/usr/bin/env node
// Made by \`ctxpipe aws init\`. Edit ${appConfigFile}, not this file.
import { readFileSync } from "node:fs"

import { CtxPipe } from "@ctxpipe/aws-cdk"
import * as cdk from "aws-cdk-lib"
import * as acm from "aws-cdk-lib/aws-certificatemanager"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as route53 from "aws-cdk-lib/aws-route53"

const config = JSON.parse(
  readFileSync(new URL("../${appConfigFile}", import.meta.url), "utf8"),
)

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

// The secret of the decision-model key, for the provider (the same name as
// decisionKeySecretName() of the ctxpipe CLI).
const decisionKeySecret = \`ctxpipe/\${config.stackName}/decision-model-api-key/\${config.decisionModel.provider}\`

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
      agentSubnetCidr: network.agentSubnetCidr,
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
