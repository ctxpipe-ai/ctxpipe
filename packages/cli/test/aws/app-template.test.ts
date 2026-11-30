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
    const { customDomain } = props
    writeFileSync(process.env.PROPS_OUT, JSON.stringify({
      domainName: customDomain.domainName,
      hostedZone: [customDomain.hostedZone.hostedZoneId, customDomain.hostedZone.zoneName],
      size: props.size,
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
}

function synthProps(config: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "ctxpipe-aws-app-"))
  mkdirSync(join(dir, "bin"))
  mkdirSync(join(dir, "node_modules/@ctxpipe/aws-cdk"), { recursive: true })
  writeFileSync(join(dir, "package.json"), '{"type":"module"}')
  writeFileSync(join(dir, "ctxpipe.aws.json"), JSON.stringify(config))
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
  expect(run.stderr).toBe("")
  expect(run.status).toBe(0)
  return JSON.parse(readFileSync(out, "utf8"))
}

describe("bin/app.ts of ctxpipe aws init", () => {
  it("gives the Route 53 zone of the config as an imported hosted zone", () => {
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
    })
  })
})
