import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { initApp } from "../../src/aws/init.js"
import type { CheckResult } from "../../src/aws/result.js"

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "../..")
const registry = "https://registry.example.test/"
const route53 = "https://route53.amazonaws.com/2013-04-01/hostedzone"

interface Zone {
  id: string
  name: string
  private?: boolean
}

function zonesXml(zones: Zone[]): string {
  const items = zones
    .map(
      (z) =>
        `<HostedZone><Id>/hostedzone/${z.id}</Id><Name>${z.name}.</Name><CallerReference>r</CallerReference><Config><PrivateZone>${z.private ? "true" : "false"}</PrivateZone></Config><ResourceRecordSetCount>2</ResourceRecordSetCount></HostedZone>`,
    )
    .join("")
  return `<?xml version="1.0" encoding="UTF-8"?><ListHostedZonesResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><HostedZones>${items}</HostedZones><IsTruncated>false</IsTruncated><MaxItems>100</MaxItems></ListHostedZonesResponse>`
}

function hostedZones(zones: Zone[]) {
  return http.get(
    route53,
    () =>
      new HttpResponse(zonesXml(zones), {
        headers: { "content-type": "text/xml" },
      }),
  )
}

function npmLatest(version: string) {
  return http.get(`${registry}@ctxpipe%2faws-cdk`, () =>
    HttpResponse.json({
      "dist-tags": { latest: version, canary: "0.0.0-canary-1" },
      versions: {
        [version]: {
          dependencies: { "aws-cdk-lib": "^2.260.0", constructs: "^10.6.0" },
        },
      },
    }),
  )
}

const server = setupServer()
let work: string
let log: string

beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterAll(() => server.close())

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ctxpipe-aws-init-"))
  // Fake npm and npx: they log their arguments, and exit with the code of
  // FAKE_<NAME>_EXIT.
  const bin = join(work, "fake-bin")
  mkdirSync(bin)
  log = join(work, "calls.log")
  for (const name of ["npm", "npx"]) {
    const path = join(bin, name)
    writeFileSync(
      path,
      `#!/bin/sh\necho "${name} $*" >> "${log}"\necho "${name} output"\nexit \${FAKE_${name.toUpperCase()}_EXIT:-0}\n`,
    )
    chmodSync(path, 0o755)
  }
  const awsConfig = join(work, "aws-config")
  writeFileSync(
    awsConfig,
    "[default]\nregion = eu-west-1\n\n[profile sandbox]\nregion = ap-southeast-2\n",
  )
  const awsCredentials = join(work, "aws-credentials")
  writeFileSync(
    awsCredentials,
    "[sandbox]\naws_access_key_id = AKIDSANDBOX\naws_secret_access_key = secret\n",
  )
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
  vi.stubEnv("npm_config_registry", registry)
  vi.stubEnv("AWS_CONFIG_FILE", awsConfig)
  vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", awsCredentials)
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret")
  vi.stubEnv("AWS_PROFILE", undefined)
  vi.stubEnv("AWS_REGION", undefined)
  vi.stubEnv("AWS_DEFAULT_REGION", undefined)
})

afterEach(() => {
  server.resetHandlers()
  vi.unstubAllEnvs()
})

const flags = {
  domain: "App.Ctxpipe.Example.com.",
  adminEmail: "admin@example.com",
}

function calls(): string[] {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []
}

function statuses(checks: CheckResult[]): Record<string, string> {
  return Object.fromEntries(checks.map((c) => [c.id, c.status]))
}

describe("ctxpipe aws init", () => {
  it("writes the app for the longest public zone, pins npm latest, and runs install and synth", async () => {
    server.use(
      hostedZones([
        { id: "ZPARENT", name: "example.com" },
        { id: "ZPRIVATE", name: "app.ctxpipe.example.com", private: true },
        { id: "ZCHILD", name: "ctxpipe.example.com" },
      ]),
      npmLatest("4.0.0"),
    )
    const out = await initApp(flags, () => {}, work)
    const dir = join(work, "ctxpipe-aws")

    expect(statuses(out.checks)).toEqual({
      "dns.zone": "pass",
      "construct.version": "pass",
      "app.files": "pass",
      "npm.install": "pass",
      "cdk.synth": "pass",
    })
    const config = {
      stackName: "Ctxpipe",
      region: "eu-west-1",
      domain: "app.ctxpipe.example.com",
      adminEmail: "admin@example.com",
      size: "small",
      hostedZoneId: "ZCHILD",
      hostedZoneName: "ctxpipe.example.com",
    }
    expect(out.config).toEqual(config)
    expect(
      JSON.parse(readFileSync(join(dir, "ctxpipe.aws.json"), "utf8")),
    ).toEqual(config)
    expect(
      JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).dependencies,
    ).toMatchObject({
      "@ctxpipe/aws-cdk": "4.0.0",
      "aws-cdk-lib": "^2.260.0",
      constructs: "^10.6.0",
    })
    expect(readFileSync(join(dir, "bin", "app.ts"), "utf8")).toContain(
      `cdk.SecretValue.secretsManager(\n      \`ctxpipe/\${config.stackName}/decision-model-api-key\`,`,
    )
    expect(JSON.parse(readFileSync(join(dir, "cdk.json"), "utf8"))).toEqual({
      app: "npx tsx bin/app.ts",
    })
    expect(calls()).toEqual([
      "npm install --ignore-scripts --no-audit --no-fund",
      "npx --no -- cdk synth --quiet",
    ])
  })

  it("uses the region and the credentials of --profile, and passes it to cdk synth", async () => {
    let auth = ""
    server.use(
      http.get(route53, ({ request }) => {
        auth = request.headers.get("authorization") ?? ""
        return new HttpResponse(
          zonesXml([{ id: "ZPARENT", name: "example.com" }]),
          { headers: { "content-type": "text/xml" } },
        )
      }),
      npmLatest("4.1.2"),
    )
    const out = await initApp({ ...flags, profile: "sandbox" }, () => {}, work)
    expect(out.config).toMatchObject({
      region: "ap-southeast-2",
      profile: "sandbox",
      hostedZoneId: "ZPARENT",
    })
    expect(auth).toContain("Credential=AKIDSANDBOX/")
    expect(calls()[1]).toBe("npx --no -- cdk synth --quiet --profile sandbox")
  })

  it("needs a person when no public zone holds the domain, and writes nothing", async () => {
    server.use(
      hostedZones([
        { id: "ZOTHER", name: "other.com" },
        { id: "ZPRIVATE", name: "example.com", private: true },
      ]),
    )
    const out = await initApp(flags, () => {}, work)
    expect(out.checks).toHaveLength(1)
    expect(out.checks[0]).toMatchObject({
      id: "dns.zone",
      status: "needs_person",
    })
    expect(out.checks[0]?.fix?.say).toMatch(/hosted zone/)
    expect(existsSync(join(work, "ctxpipe-aws"))).toBe(false)
  })

  it("needs a person to sign in when the credentials expired", async () => {
    server.use(
      http.get(
        route53,
        () =>
          new HttpResponse(
            '<?xml version="1.0"?><ErrorResponse xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><Error><Type>Sender</Type><Code>ExpiredToken</Code><Message>The security token included in the request is expired</Message></Error><RequestId>r</RequestId></ErrorResponse>',
            { status: 403, headers: { "content-type": "text/xml" } },
          ),
      ),
    )
    const out = await initApp({ ...flags, profile: "sandbox" }, () => {}, work)
    expect(out.checks).toEqual([
      expect.objectContaining({
        id: "aws.credentials",
        status: "needs_person",
        fix: expect.objectContaining({
          command: "aws sso login --profile sandbox",
          // The user never signs in in a shell of the agent.
          say: expect.stringContaining("in a terminal of your own"),
        }),
      }),
    ])
  })

  it("refuses a --profile that holds a shell character, before any AWS call", async () => {
    await expect(
      initApp({ ...flags, profile: "x$(id)" }, () => {}, work),
    ).rejects.toThrow(/--profile must be an AWS profile name/)
  })

  it("gives a retry command with the folder quoted for the shell", async () => {
    server.use(
      hostedZones([{ id: "ZPARENT", name: "example.com" }]),
      npmLatest("4.0.0"),
    )
    vi.stubEnv("FAKE_NPM_EXIT", "1")
    const out = await initApp({ ...flags, dir: "it's mine" }, () => {}, work)
    expect(out.checks.find((c) => c.id === "npm.install")?.fix?.command).toBe(
      `cd '${work}/it'\\''s mine' && npm install --ignore-scripts --no-audit --no-fund`,
    )
  })

  it("fails before it writes files when npm latest is older than 4.0.0", async () => {
    server.use(
      hostedZones([{ id: "ZPARENT", name: "example.com" }]),
      npmLatest("3.2.0"),
    )
    const out = await initApp(flags, () => {}, work)
    expect(statuses(out.checks)).toEqual({
      "dns.zone": "pass",
      "construct.version": "fail",
    })
    expect(existsSync(join(work, "ctxpipe-aws"))).toBe(false)
  })

  it("fails and does not synth when npm install fails", async () => {
    server.use(
      hostedZones([{ id: "ZPARENT", name: "example.com" }]),
      npmLatest("4.0.0"),
    )
    vi.stubEnv("FAKE_NPM_EXIT", "1")
    const out = await initApp(flags, () => {}, work)
    const install = out.checks.find((c) => c.id === "npm.install")
    expect(install?.status).toBe("fail")
    expect(install?.detail).toContain("npm output")
    expect(calls()).toEqual([
      "npm install --ignore-scripts --no-audit --no-fund",
    ])
  })

  it("runs again in its own app folder, and refuses another folder that is not empty", async () => {
    server.use(
      hostedZones([{ id: "ZPARENT", name: "example.com" }]),
      npmLatest("4.0.0"),
    )
    expect(
      statuses((await initApp(flags, () => {}, work)).checks)["cdk.synth"],
    ).toBe("pass")
    expect(
      statuses((await initApp(flags, () => {}, work)).checks)["cdk.synth"],
    ).toBe("pass")

    mkdirSync(join(work, "other"))
    writeFileSync(join(work, "other", "notes.txt"), "mine")
    const run = spawnSync(
      process.execPath,
      [
        join(pkgRoot, "bin/ctxpipe.js"),
        "aws",
        "init",
        "--domain",
        flags.domain,
        "--admin-email",
        flags.adminEmail,
        "--dir",
        "other",
        "--json",
      ],
      { cwd: work, encoding: "utf8" },
    )
    expect(run.status).toBe(3)
    expect(JSON.parse(run.stdout)).toMatchObject({
      exitCode: 3,
      error: expect.stringContaining("is not empty"),
    })
  })
})

describe("ctxpipe aws init from the command line", () => {
  it("never prompts: a missing flag gives exit code 3 and its allowed question", () => {
    const result = spawnSync(
      process.execPath,
      [join(pkgRoot, "bin/ctxpipe.js"), "aws", "init", "--json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    )
    expect(result.status).toBe(3)
    const out = JSON.parse(result.stdout)
    expect(out.missing.map((m: { flag: string }) => m.flag)).toEqual([
      "--domain",
      "--admin-email",
    ])
    expect(out.missing[0].ask).toContain("Which domain name")
  })

  it("loads no AWS SDK module until an aws command runs", () => {
    const script = `
      import { registerHooks } from "node:module"
      const loaded = []
      registerHooks({
        resolve(specifier, context, next) {
          const result = next(specifier, context)
          if (result.url.includes("@aws-sdk")) loaded.push(result.url)
          return result
        },
      })
      const { runProgram } = await import(${JSON.stringify(join(pkgRoot, "dist/program.js"))})
      await runProgram([])
      console.error("BEFORE=" + loaded.length)
      await import(${JSON.stringify(join(pkgRoot, "dist/aws/init.js"))})
      console.error("AFTER=" + (loaded.length > 0))
    `
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    )
    expect(result.stderr).toContain("BEFORE=0")
    // The control: the hook sees the SDK when the init module loads.
    expect(result.stderr).toContain("AFTER=true")
  })
})
