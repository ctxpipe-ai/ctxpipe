import { spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { decisionKeySecretName } from "../../src/aws/app-config.js"
import { appTs } from "../../src/aws/app-template.js"

/*
 * bin/app.ts of `ctxpipe aws init`, run with the real aws-cdk-lib. The
 * construct is the one module that the test fakes: the app folder installs
 * @ctxpipe/aws-cdk from npm, and its 4.0.0 is not released yet. The
 * construct is a fake that writes the props it gets, as the CDK resources
 * show them, so the test reads what the stack would get from
 * ctxpipe.aws.json, with no AWS call and no lookup.
 */

const FAKE_CONSTRUCT = `
const { writeFileSync } = require("node:fs")
exports.CtxPipe = class CtxPipe {
  constructor(scope, id, props) {
    const { customDomain, network, loadBalancer } = props
    const subnets = (selection) => {
      const { subnets } = network.vpc.selectSubnets(selection)
      return subnets.map((s) => [s.subnetId, s.availabilityZone, s.routeTable.routeTableId, s.ipv4CidrBlock])
    }
    writeFileSync(process.env.PROPS_OUT, JSON.stringify({
      domainName: customDomain.domainName,
      hostedZone: customDomain.hostedZone && [customDomain.hostedZone.hostedZoneId, customDomain.hostedZone.zoneName],
      certificateArn: customDomain.certificate?.certificateArn,
      vpc: network && [network.vpc.vpcId, network.vpc.vpcCidrBlock, network.vpc.availabilityZones],
      publicSubnets: network && subnets(network.publicSubnets),
      privateSubnets: network && subnets(network.privateSubnets),
      allowedCidrs: loadBalancer?.allowedCidrs,
      size: props.size,
      decisionModel: [props.decisionModel.provider, props.decisionModel.model, props.decisionModel.baseUrl],
      decisionKey: require("aws-cdk-lib").Stack.of(scope).resolve(props.decisionModel.apiKey),
      modelProvider: props.modelProvider.kind,
    }))
  }
}
`

const base = {
  stackName: "Ctxpipe",
  region: "us-east-1",
  domain: "ctxpipe.example.com",
  adminEmail: "admin@example.com",
  size: "small",
  decisionModel: {
    provider: "gemini",
  },
}

function synthProps(config: Record<string, unknown>) {
  const run = runApp(config)
  expect(run.stderr).toBe("")
  expect(run.status).toBe(0)
  return JSON.parse(readFileSync(run.out, "utf8"))
}

function runApp(
  config: Record<string, unknown>,
  edit: (json: string) => string = (json) => json,
) {
  const dir = mkdtempSync(join(tmpdir(), "ctxpipe-aws-app-"))
  mkdirSync(join(dir, "bin"))
  mkdirSync(join(dir, "node_modules/@ctxpipe/aws-cdk"), { recursive: true })
  writeFileSync(join(dir, "package.json"), '{"type":"module"}')
  writeFileSync(join(dir, "ctxpipe.aws.json"), edit(JSON.stringify(config)))
  writeFileSync(join(dir, "bin/app.ts"), appTs)
  writeFileSync(
    join(dir, "node_modules/@ctxpipe/aws-cdk/package.json"),
    '{"name":"@ctxpipe/aws-cdk","main":"index.cjs"}',
  )
  writeFileSync(
    join(dir, "node_modules/@ctxpipe/aws-cdk/index.cjs"),
    FAKE_CONSTRUCT,
  )
  // The real aws-cdk-lib and constructs of this package.
  const packages = {
    "aws-cdk-lib": import.meta.resolve("aws-cdk-lib/package.json"),
    constructs: import.meta.resolve("constructs/package.json"),
  }
  for (const [name, url] of Object.entries(packages))
    symlinkSync(
      realpathSync(dirname(fileURLToPath(url))),
      join(dir, "node_modules", name),
    )
  const out = join(dir, "props.json")
  const run = spawnSync(process.execPath, ["bin/app.ts"], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PROPS_OUT: out,
      CDK_DEFAULT_ACCOUNT: "111122223333",
    },
  })
  return { ...run, out }
}

describe("bin/app.ts of ctxpipe aws init", () => {
  it("gives the Route 53 zone and a new VPC, open to all, for a config with a zone", () => {
    expect(
      synthProps({
        ...base,
        hostedZoneId: "Z0FAKEZONE",
        hostedZoneName: "example.com",
      }),
    ).toEqual({
      domainName: "ctxpipe.example.com",
      hostedZone: ["Z0FAKEZONE", "example.com"],
      size: "small",
      decisionModel: ["gemini", null, null],
      decisionKey:
        "{{resolve:secretsmanager:ctxpipe/Ctxpipe/decision-model-api-key/gemini:SecretString:::}}",
      modelProvider: "bedrock",
    })
  })

  // CTX-2079: the app writes the decision model that the user chose, not a
  // default provider.
  it("gives the decision model of the config", () => {
    const props = synthProps({
      ...base,
      hostedZoneId: "Z0FAKEZONE",
      hostedZoneName: "example.com",
      decisionModel: {
        provider: "openai",
        model: "gpt-6-luna",
        baseUrl: "https://models.example.com/v1",
      },
    })
    expect(props.decisionModel).toEqual([
      "openai",
      "gpt-6-luna",
      "https://models.example.com/v1",
    ])
    // CTX-2079: the key of one endpoint never goes to another. The secret
    // follows the provider and the endpoint of the config at each synth.
    expect(props.decisionKey).toContain(
      `secretsmanager:${decisionKeySecretName("Ctxpipe", {
        provider: "openai",
        baseUrl: "https://models.example.com/v1",
      })}:`,
    )
  })

  // CTX-2079: a dynamic reference would put a secret where a plain setting goes.
  it("refuses a CloudFormation dynamic reference in the config, also behind JSON escapes", () => {
    const run = runApp(
      {
        ...base,
        decisionModel: {
          provider: "openai",
          model: "BRACESresolve:secretsmanager:other-key:SecretString}}",
        },
      },
      (json) => json.replace("BRACES", "\\u007b\\u007b"),
    )
    expect(run.status).not.toBe(0)
    expect(run.stderr).toContain("dynamic reference")
  })

  it("gives the VPC, its subnets with their CIDRs, the certificate and the CIDRs of a bring-your-own config, with no zone", () => {
    const subnet = (id: string, zone: string, table: string, cidr: string) => ({
      id,
      availabilityZone: zone,
      routeTableId: table,
      cidr,
    })
    const props = synthProps({
      ...base,
      certificateArn:
        "arn:aws:acm:us-east-1:111122223333:certificate/0f0f0f0f-1111-2222-3333-444455556666",
      network: {
        vpcId: "vpc-0b1e",
        vpcCidr: "10.20.0.0/16",
        publicSubnets: [
          subnet("subnet-0a1", "us-east-1a", "rtb-0b0b", "10.20.0.0/24"),
          subnet("subnet-0b1", "us-east-1b", "rtb-0b0b", "10.20.1.0/24"),
        ],
        privateSubnets: [
          subnet("subnet-0a2", "us-east-1a", "rtb-0c0c", "10.20.16.0/20"),
          subnet("subnet-0b2", "us-east-1b", "rtb-0c0c", "10.20.32.0/20"),
          subnet("subnet-0c2", "us-east-1c", "rtb-0d0d", "10.20.48.0/20"),
        ],
      },
      allowedCidrs: ["203.0.113.0/24", "198.51.100.0/24"],
    })
    expect(props).toEqual({
      domainName: "ctxpipe.example.com",
      certificateArn:
        "arn:aws:acm:us-east-1:111122223333:certificate/0f0f0f0f-1111-2222-3333-444455556666",
      vpc: [
        "vpc-0b1e",
        "10.20.0.0/16",
        ["us-east-1a", "us-east-1b", "us-east-1c"],
      ],
      publicSubnets: [
        ["subnet-0a1", "us-east-1a", "rtb-0b0b", "10.20.0.0/24"],
        ["subnet-0b1", "us-east-1b", "rtb-0b0b", "10.20.1.0/24"],
      ],
      privateSubnets: [
        ["subnet-0a2", "us-east-1a", "rtb-0c0c", "10.20.16.0/20"],
        ["subnet-0b2", "us-east-1b", "rtb-0c0c", "10.20.32.0/20"],
        ["subnet-0c2", "us-east-1c", "rtb-0d0d", "10.20.48.0/20"],
      ],
      allowedCidrs: ["203.0.113.0/24", "198.51.100.0/24"],
      size: "small",
      decisionModel: ["gemini", null, null],
      decisionKey:
        "{{resolve:secretsmanager:ctxpipe/Ctxpipe/decision-model-api-key/gemini:SecretString:::}}",
      modelProvider: "bedrock",
    })
  })
})
