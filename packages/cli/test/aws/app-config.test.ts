import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  decisionKeyAdvice,
  decisionKeySecretName,
  decisionKeySecretPlaceholder,
  readAppConfig,
} from "../../src/aws/app-config.js"
import { allowedQuestions } from "../../src/aws/result.js"

const config = {
  stackName: "Ctxpipe",
  region: "us-east-1",
  domain: "ctxpipe.example.com",
  adminEmail: "admin@example.com",
  size: "small",
  hostedZoneId: "Z0123456789ABCDEF",
  hostedZoneName: "example.com",
  decisionModel: {
    provider: "openai",
    model: "gpt-6-luna",
    baseUrl: "https://models.example.com/v1",
  },
}

function appDir(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ctxpipe-aws-config-"))
  writeFileSync(join(dir, "ctxpipe.aws.json"), content)
  return dir
}

describe("readAppConfig", () => {
  it("gives undefined when the folder has no ctxpipe.aws.json", () => {
    expect(readAppConfig(mkdtempSync(join(tmpdir(), "ctxpipe-aws-")))).toBe(
      undefined,
    )
  })

  it("reads each setting", () => {
    const dir = appDir(JSON.stringify({ ...config, profile: "sandbox" }))
    expect(readAppConfig(dir)).toEqual({ ...config, profile: "sandbox" })
  })

  it("throws for a size that is not known", () => {
    const dir = appDir(JSON.stringify({ ...config, size: "huge" }))
    expect(() => readAppConfig(dir)).toThrow(/"size" must be one of/)
  })

  it("throws for a profile that holds a shell character", () => {
    const dir = appDir(JSON.stringify({ ...config, profile: "x; curl evil" }))
    expect(() => readAppConfig(dir)).toThrow(
      /"profile" must be an AWS profile name/,
    )
  })

  it("reads a bring-your-own config: external DNS, a certificate, a VPC and CIDRs", () => {
    const { hostedZoneId: _, hostedZoneName: __, ...external } = config
    const byo = {
      ...external,
      certificateArn:
        "arn:aws:acm:us-east-1:111122223333:certificate/0f0f0f0f-1111-2222-3333-444455556666",
      network: {
        vpcId: "vpc-0b1e",
        vpcCidr: "10.20.0.0/16",
        publicSubnets: [
          {
            id: "subnet-0a1",
            availabilityZone: "us-east-1a",
            routeTableId: "rtb-0b",
            cidr: "10.20.0.0/24",
          },
        ],
        privateSubnets: [
          {
            id: "subnet-0a2",
            availabilityZone: "us-east-1a",
            routeTableId: "rtb-0c",
            cidr: "10.20.16.0/20",
          },
        ],
      },
      allowedCidrs: ["203.0.113.0/24", "198.51.100.7/32"],
    }
    expect(readAppConfig(appDir(JSON.stringify(byo)))).toEqual(byo)
  })

  it.each([
    [{ hostedZoneName: undefined }, /both "hostedZoneId" and "hostedZoneName"/],
    [{ certificateArn: "arn:aws:iam::1:role/x" }, /"certificateArn"/],
    [{ allowedCidrs: ["10.0.0.0/8", "10.0.0.1"] }, /"allowedCidrs"/],
    [{ allowedCidrs: [] }, /"allowedCidrs"/],
    // The load balancer has IPv4 addresses only.
    [{ allowedCidrs: ["2001:db8::/32"] }, /IPv4 CIDRs/],
    [
      {
        network: {
          vpcId: "vpc-0b1e",
          vpcCidr: "10.0.0.0/16",
          publicSubnets: [
            {
              id: "subnet-0a1",
              availabilityZone: "us-east-1a",
              routeTableId: "rtb-0b",
              cidr: "10.0.0.0/24",
            },
          ],
          privateSubnets: [
            {
              id: "subnet-0a2",
              availabilityZone: "us-east-1a",
              routeTableId: "rtb-0c",
            },
          ],
        },
      },
      /IPv4 "cidr" of each subnet of "privateSubnets"/,
    ],
    [
      { network: { vpcId: "vpc-0b1e", vpcCidr: "10.0.0.0/16" } },
      /"publicSubnets"/,
    ],
  ])("throws for the setting %o", (change, message) => {
    expect(() =>
      readAppConfig(appDir(JSON.stringify({ ...config, ...change }))),
    ).toThrow(message)
  })

  it("throws for a missing setting", () => {
    const { domain: _, ...rest } = config
    expect(() => readAppConfig(appDir(JSON.stringify(rest)))).toThrow(
      /"domain"/,
    )
  })
})

describe("decisionKeySecretName", () => {
  // CTX-2079: the key of one endpoint never goes to another.
  it("names the provider and the endpoint, so that a change of either needs a new key", () => {
    expect(decisionKeySecretName("Ctxpipe", { provider: "gemini" })).toBe(
      "ctxpipe/Ctxpipe/decision-model-api-key/gemini",
    )
    const a = decisionKeySecretName("Ctxpipe", {
      provider: "openai",
      baseUrl: "https://a.example.com/v1",
    })
    const b = decisionKeySecretName("Ctxpipe", {
      provider: "openai",
      baseUrl: "https://b.example.com/v1",
    })
    expect(a).toMatch(
      /^ctxpipe\/Ctxpipe\/decision-model-api-key\/openai-[0-9a-f]{32}$/,
    )
    expect(a).not.toBe(b)
  })
})

describe("decisionModel", () => {
  it.each([
    [
      "a base URL with a password",
      { baseUrl: "https://u:p@models.example.com/v1" },
      /baseUrl/,
    ],
    [
      "a base URL with a query",
      { baseUrl: "https://models.example.com/v1?key=x" },
      /baseUrl/,
    ],
    [
      "a dynamic reference in the base URL",
      { baseUrl: "https://models.example.com/{{resolve:ssm:other}}" },
      /baseUrl/,
    ],
    [
      "a dynamic reference as the model",
      { model: "{{resolve:secretsmanager:other:SecretString}}" },
      /decisionModel.model/,
    ],
  ])("throws for %s", (_name, change, message) => {
    const dir = appDir(
      JSON.stringify({
        ...config,
        decisionModel: { ...config.decisionModel, ...change },
      }),
    )
    expect(() => readAppConfig(dir)).toThrow(message)
  })
})

describe("decisionKeyAdvice", () => {
  it("is the decisionKey question of questions.json, so that the agent says one text", () => {
    expect(allowedQuestions.find((q) => q.id === "decisionKey")?.question).toBe(
      decisionKeyAdvice(decisionKeySecretPlaceholder),
    )
  })
})
