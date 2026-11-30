import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  decisionKeySecretName,
  propsOf,
  readAppConfig,
} from "../../src/aws/app-config.js"

const config = {
  stackName: "Ctxpipe",
  region: "us-east-1",
  domain: "ctxpipe.example.com",
  adminEmail: "admin@example.com",
  size: "small",
  hostedZoneId: "Z0123456789ABCDEF",
  hostedZoneName: "example.com",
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

  it("throws for a missing setting", () => {
    const { hostedZoneId: _, ...rest } = config
    expect(() => readAppConfig(appDir(JSON.stringify(rest)))).toThrow(
      /"hostedZoneId"/,
    )
  })
})

describe("propsOf", () => {
  it("gives the CtxPipe props of bin/app.ts without the secret", () => {
    const dir = appDir(JSON.stringify(config))
    const read = readAppConfig(dir)
    if (!read) throw new Error("no config")
    expect(propsOf(read)).toEqual({
      size: "small",
      customDomain: {
        domainName: "ctxpipe.example.com",
        hostedZoneId: "Z0123456789ABCDEF",
      },
      modelProvider: { kind: "bedrock" },
      decisionModel: { provider: "openrouter" },
    })
    expect(decisionKeySecretName(read.stackName)).toBe(
      "ctxpipe/Ctxpipe/decision-model-api-key",
    )
  })
})
