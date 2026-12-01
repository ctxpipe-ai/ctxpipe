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
  // Optional: the model that reads the images of the knowledge plane.
  vision:
    typeof ctx("modelVision") === "string"
      ? String(ctx("modelVision"))
      : undefined,
}
// Bedrock has no decision model for the knowledge plane, so the construct
// requires one: synth fails without it. The plane's decisions go to
// `decisionProvider`, with the key of the Secrets Manager secret
// `decisionApiKeySecretArn`.
const decisionProvider = ctx("decisionProvider")
const decisionModel: CtxPipeProps["decisionModel"] =
  typeof decisionProvider === "string" && decisionProvider.length > 0
    ? {
        provider: decisionProvider as NonNullable<
          CtxPipeProps["decisionModel"]
        >["provider"],
        apiKey: cdk.SecretValue.secretsManager(
          String(ctx("decisionApiKeySecretArn") ?? ""),
        ),
      }
    : undefined

/** `CtxPipe` is a construct; AWS resources must live under a {@link cdk.Stack}. */
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
}
const stack = new cdk.Stack(app, stackName, { stackName, env })

// External DNS (4.0.0 and later): with `certificateArn`, the stack takes
// that issued certificate, and its output `DnsRecords` gives the records
// for the DNS admin of the domain.
const hostedZoneId = String(ctx("hostedZoneId") ?? "")
const certificateArn = String(ctx("certificateArn") ?? "")
const domainName = String(ctx("domainName") ?? "")
// A version before 4.0.0 requires `orgSlug` and `customDomain.hostedZoneId`.
// 4.0.0 ignores both, and takes `customDomain.hostedZone`. The release test
// deploys such a version (npm `latest`) with this app.
const orgSlug = ctx("orgSlug")
// `certificateArn` wins over the zone of `cdk.json`.
const customDomain: CtxPipeProps["customDomain"] = !certificateArn
  ? {
      domainName,
      hostedZone: cdk.aws_route53.HostedZone.fromHostedZoneAttributes(
        stack,
        "HostedZone",
        { hostedZoneId, zoneName: String(ctx("hostedZoneName") ?? "") },
      ),
      // A spread, so that the 4.0.0 type allows this 3.x prop.
      ...{ hostedZoneId },
    }
  : {
      domainName,
      certificate: cdk.aws_certificatemanager.Certificate.fromCertificateArn(
        stack,
        "Certificate",
        certificateArn,
      ),
    }

// An existing network (4.0.0 and later), as a customer with a VPC has it:
// with `newNetwork`, a stack of its own makes a VPC with public and private
// subnets and one NAT gateway, and the ctxpipe stack goes into it. Delete
// the ctxpipe stack first: it uses the exports of the network stack.
const network: CtxPipeProps["network"] = ctx("newNetwork")
  ? {
      vpc: new cdk.aws_ec2.Vpc(
        new cdk.Stack(app, `${stackName}-Network`, {
          stackName: `${stackName}-Network`,
          env,
        }),
        "Vpc",
        {
          maxAzs: 2,
          natGateways: 1,
          subnetConfiguration: [
            { name: "public", subnetType: cdk.aws_ec2.SubnetType.PUBLIC },
            {
              name: "private",
              subnetType: cdk.aws_ec2.SubnetType.PRIVATE_WITH_EGRESS,
            },
          ],
        },
      ),
      privateSubnets: {
        subnetType: cdk.aws_ec2.SubnetType.PRIVATE_WITH_EGRESS,
      },
    }
  : undefined
// The IPv4 CIDRs that the load balancer admits, comma-separated (for
// example the ranges of Cloudflare in front of the stack).
const allowedCidrs = String(ctx("allowedCidrs") ?? "")
  .split(",")
  .map((cidr) => cidr.trim())
  .filter(Boolean)

const ctxPipeProps: CtxPipeProps = {
  ...(typeof orgSlug === "string" ? { orgSlug } : {}),
  size,
  modelProvider: { kind: "bedrock", models },
  decisionModel,
  customDomain,
  ...(network ? { network } : {}),
  ...(allowedCidrs.length > 0 ? { loadBalancer: { allowedCidrs } } : {}),
}

new CtxPipe(stack, "CtxPipe", ctxPipeProps)

// Only for an older version whose pinned Aurora minor AWS no longer offers
// for a new cluster (3.2.0 pins 16.4): the engine version of the cluster, for
// example `16.13`. AWS upgrades such a minor in place on an existing cluster,
// so a stack of that version runs a newer minor today.
const auroraEngineVersion = ctx("auroraEngineVersion")
if (typeof auroraEngineVersion === "string" && auroraEngineVersion.length > 0)
  for (const node of stack.node.findAll())
    if (node instanceof cdk.aws_rds.CfnDBCluster)
      node.engineVersion = auroraEngineVersion
