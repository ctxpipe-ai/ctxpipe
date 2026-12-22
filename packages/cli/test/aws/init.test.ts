import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
import {
  awsHandlers,
  CERT_ARN,
  healthyWorld,
  userVpc,
  VPC_ID,
  type World,
} from "./doctor/fake-aws.js"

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
  decisionProvider: "gemini",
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
      decisionModel: {
        provider: "gemini",
      },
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
      "cdk.SecretValue.secretsManager(decisionKeySecret)",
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
        "--decision-provider",
        flags.decisionProvider,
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

describe("ctxpipe aws init, bring your own (ADR-076 decision 7)", () => {
  let world: World
  const byo = { ...flags, region: "us-east-1" }
  const appConfig = () =>
    JSON.parse(readFileSync(join(work, "ctxpipe-aws/ctxpipe.aws.json"), "utf8"))

  beforeEach(() => {
    world = healthyWorld()
    // No Route 53 zone of the account holds the domain: external DNS.
    world.zones = [{ id: "ZOTHER", name: "other.test", nameServers: [] }]
    server.use(...awsHandlers(world), npmLatest("4.0.0"))
  })

  it("with external DNS and no certificate, writes no zone and skips cdk synth", async () => {
    world.certificates = [
      {
        arn: CERT_ARN,
        domain: "app.ctxpipe.example.com",
        status: "PENDING_VALIDATION",
      },
    ]
    const out = await initApp(byo, () => {}, work)
    expect(statuses(out.checks)).toEqual({
      "dns.zone": "skip",
      "dns.certificate": "warn",
      "construct.version": "pass",
      "app.files": "pass",
      "npm.install": "pass",
      "cdk.synth": "skip",
    })
    expect(
      out.checks.find((c) => c.id === "dns.certificate")?.fix,
    ).toMatchObject({
      byDeploy: true,
    })
    expect(appConfig()).toEqual({
      stackName: "Ctxpipe",
      region: "us-east-1",
      domain: "app.ctxpipe.example.com",
      adminEmail: "admin@example.com",
      size: "small",
      decisionModel: {
        provider: "gemini",
      },
    })
    expect(calls()).toEqual([
      "npm install --ignore-scripts --no-audit --no-fund",
    ])
  })

  it("with external DNS, writes the issued certificate that covers the domain, and runs cdk synth", async () => {
    world.certificates = [
      { arn: `${CERT_ARN}0`, domain: "other.test", status: "ISSUED" },
      { arn: CERT_ARN, domain: "*.ctxpipe.example.com", status: "ISSUED" },
    ]
    const out = await initApp(byo, () => {}, work)
    expect(statuses(out.checks)["cdk.synth"]).toBe("pass")
    expect(appConfig()).toMatchObject({ certificateArn: CERT_ARN })
    expect(appConfig().hostedZoneId).toBeUndefined()
  })

  it("with external DNS, finds an issued ECDSA certificate, which ACM does not list by default", async () => {
    world.certificates = [
      {
        arn: CERT_ARN,
        domain: "app.ctxpipe.example.com",
        status: "ISSUED",
        keyType: "EC_prime256v1",
      },
    ]
    await initApp(byo, () => {}, work)
    expect(appConfig()).toMatchObject({ certificateArn: CERT_ARN })
  })

  it("writes the certificate of --certificate-arn, with no ACM call", async () => {
    const out = await initApp(
      { ...byo, certificateArn: CERT_ARN },
      () => {},
      work,
    )
    expect(statuses(out.checks)["cdk.synth"]).toBe("pass")
    expect(appConfig()).toMatchObject({ certificateArn: CERT_ARN })
    expect(world.calls.some((call) => call.startsWith("acm:"))).toBe(false)
  })

  it("refuses a --certificate-arn of another region before any AWS call", async () => {
    await expect(
      initApp(
        { ...byo, certificateArn: CERT_ARN.replace("us-east-1", "eu-west-1") },
        () => {},
        work,
      ),
    ).rejects.toThrow(/region of the stack, us-east-1/)
    expect(world.calls).toEqual([])
  })

  it("writes the subnets of --vpc-id with their zones and CIDRs, and only the private subnets of --private-subnet-ids, so that cdk synth makes no lookup", async () => {
    const vpc = userVpc()
    // A third private subnet that other apps use.
    vpc.subnets.push({
      id: "subnet-0c2",
      zone: "us-east-1c",
      cidr: "10.20.48.0/20",
      free: 4000,
    })
    vpc.routeTables
      .find((table) => table.id === "rtb-0c0c")
      ?.subnets.push("subnet-0c2")
    world.vpcs.push(vpc)
    const out = await initApp(
      {
        ...byo,
        vpcId: VPC_ID,
        privateSubnetIds: "subnet-0a2, subnet-0b2",
        certificateArn: CERT_ARN,
      },
      () => {},
      work,
    )
    expect(statuses(out.checks)).toMatchObject({
      "network.vpc": "pass",
      "cdk.synth": "pass",
    })
    const subnet = (id: string, zone: string, table: string, cidr: string) => ({
      id,
      availabilityZone: zone,
      routeTableId: table,
      cidr,
    })
    expect(appConfig().network).toEqual({
      vpcId: VPC_ID,
      vpcCidr: "10.20.0.0/16",
      publicSubnets: [
        subnet("subnet-0a1", "us-east-1a", "rtb-0b0b", "10.20.0.0/24"),
        subnet("subnet-0b1", "us-east-1b", "rtb-0b0b", "10.20.1.0/24"),
      ],
      privateSubnets: [
        subnet("subnet-0a2", "us-east-1a", "rtb-0c0c", "10.20.16.0/20"),
        subnet("subnet-0b2", "us-east-1b", "rtb-0c0c", "10.20.32.0/20"),
      ],
      // The last /26 of the VPC, which no subnet uses.
      agentSubnetCidr: "10.20.255.192/26",
    })
  })

  it("writes nothing for --vpc-id with no --private-subnet-ids, and names the private subnets to select from", async () => {
    world.vpcs.push(userVpc())
    const out = await initApp({ ...byo, vpcId: VPC_ID }, () => {}, work)
    const network = out.checks.find((c) => c.id === "network.vpc")
    expect(network?.status).toBe("fail")
    expect(network?.detail).toContain(
      "subnet-0a2 (us-east-1a, 10.20.16.0/20), subnet-0b2 (us-east-1b, 10.20.32.0/20)",
    )
    // The person selects the subnets through the allowed question vpc, not the agent.
    expect(network?.fix?.say).toContain(
      "Ask the person the allowed question vpc: Do you want ctxpipe in a VPC that you have",
    )
    expect(network?.fix?.say).toContain("does only ctxpipe use?")
    expect(existsSync(join(work, "ctxpipe-aws"))).toBe(false)
  })

  it.each([
    [
      "a subnet with no egress route",
      "subnet-0a2,subnet-0c3",
      /subnet-0c3 of --private-subnet-ids/,
    ],
    [
      "a public subnet",
      "subnet-0a2,subnet-0a1",
      /subnet-0a1 of --private-subnet-ids/,
    ],
    ["private subnets in one zone", "subnet-0a2", /two Availability Zones/],
  ])(
    "writes nothing for --private-subnet-ids with %s",
    async (_, ids, message) => {
      world.vpcs.push(userVpc())
      const out = await initApp(
        {
          ...byo,
          vpcId: VPC_ID,
          privateSubnetIds: ids,
          certificateArn: CERT_ARN,
        },
        () => {},
        work,
      )
      const network = out.checks.find((c) => c.id === "network.vpc")
      expect(network?.status).toBe("fail")
      expect(`${network?.detail} ${network?.fix?.say}`).toMatch(message)
      expect(existsSync(join(work, "ctxpipe-aws"))).toBe(false)
    },
  )

  it("writes nothing when a private subnet of --private-subnet-ids holds a network interface of another app, and passes for the interfaces of the stack", async () => {
    world.vpcs.push(userVpc())
    // Agent Vault may connect to the addresses in the
    // private subnets: the CLI tests the answer to the allowed question vpc.
    world.interfaces = [
      {
        id: "eni-0own",
        subnet: "subnet-0a2",
        description: "ECS task of ctxpipe",
        group: "sg-0own",
        stack: "Ctxpipe",
      },
      {
        id: "eni-0other",
        subnet: "subnet-0b2",
        description: "billing database",
        group: "sg-0billing",
        stack: "Billing",
      },
    ]
    const flags = {
      ...byo,
      vpcId: VPC_ID,
      privateSubnetIds: "subnet-0a2,subnet-0b2",
      certificateArn: CERT_ARN,
    }
    const out = await initApp(flags, () => {}, work)
    const network = out.checks.find((c) => c.id === "network.vpc")
    expect(network?.status).toBe("fail")
    expect(network?.detail).toContain("eni-0other (billing database)")
    expect(network?.detail).not.toContain("eni-0own")
    expect(network?.fix?.say).toContain(
      "Ask the person the allowed question vpc",
    )
    expect(existsSync(join(work, "ctxpipe-aws"))).toBe(false)

    world.interfaces = world.interfaces.filter((i) => i.id === "eni-0own")
    const again = await initApp(flags, () => {}, work)
    expect(statuses(again.checks)["network.vpc"]).toBe("pass")
  })

  it("gives the agent sandboxes a range that no subnet of the VPC uses, and writes nothing when there is none", async () => {
    const vpc = userVpc()
    // A subnet with no egress route takes its range too.
    vpc.subnets.push({
      id: "subnet-0d2",
      zone: "us-east-1a",
      cidr: "10.20.128.0/17",
      free: 32000,
    })
    world.vpcs.push(vpc)
    const flags = {
      ...byo,
      vpcId: VPC_ID,
      privateSubnetIds: "subnet-0a2,subnet-0b2",
      certificateArn: CERT_ARN,
    }
    await initApp({ ...flags, dir: "first" }, () => {}, work)
    const written = JSON.parse(
      readFileSync(join(work, "first/ctxpipe.aws.json"), "utf8"),
    ) as { network: { agentSubnetCidr: string } }
    expect(written.network.agentSubnetCidr).toBe("10.20.127.192/26")

    vpc.subnets.push({
      id: "subnet-0e2",
      zone: "us-east-1a",
      cidr: "10.20.0.0/17",
      free: 32000,
    })
    const out = await initApp({ ...flags, dir: "second" }, () => {}, work)
    const network = out.checks.find((c) => c.id === "network.vpc")
    expect(network?.status).toBe("fail")
    expect(network?.detail).toContain(
      "a free private /26 range in 10.20.0.0/16",
    )
    expect(existsSync(join(work, "second"))).toBe(false)
  })

  it("keeps the range of the agent sandboxes in a second run after the deploy, and does not offer the subnet of Agent Vault", async () => {
    const vpc = userVpc()
    world.vpcs.push(vpc)
    const flags = {
      ...byo,
      vpcId: VPC_ID,
      privateSubnetIds: "subnet-0a2,subnet-0b2",
      certificateArn: CERT_ARN,
    }
    await initApp(flags, () => {}, work)
    expect(appConfig().network.agentSubnetCidr).toBe("10.20.255.192/26")

    // The stack made its two subnets in the range; the one of Agent Vault has
    // the route table of the private subnets.
    vpc.subnets.push(
      {
        id: "subnet-0f1",
        zone: "us-east-1a",
        cidr: "10.20.255.192/27",
        free: 26,
        stack: appConfig().stackName,
      },
      {
        id: "subnet-0f2",
        zone: "us-east-1a",
        cidr: "10.20.255.224/27",
        free: 26,
        stack: appConfig().stackName,
      },
    )
    vpc.routeTables
      .find((table) => table.id === "rtb-0c0c")
      ?.subnets.push("subnet-0f2")
    const again = await initApp(flags, () => {}, work)
    expect(statuses(again.checks)["network.vpc"]).toBe("pass")
    expect(appConfig().network.agentSubnetCidr).toBe("10.20.255.192/26")

    const selected = await initApp(
      { ...flags, privateSubnetIds: "subnet-0a2,subnet-0b2,subnet-0f2" },
      () => {},
      work,
    )
    const network = selected.checks.find((c) => c.id === "network.vpc")
    expect(network?.status).toBe("fail")
    expect(network?.detail).toMatch(/^subnet-0f2 of --private-subnet-ids/)
    expect(network?.detail.match(/subnet-0f2/g)).toHaveLength(1)
  })

  it("finds another range in a second run when another subnet took the earlier one before the deploy", async () => {
    const vpc = userVpc()
    world.vpcs.push(vpc)
    const flags = {
      ...byo,
      vpcId: VPC_ID,
      privateSubnetIds: "subnet-0a2,subnet-0b2",
      certificateArn: CERT_ARN,
    }
    await initApp(flags, () => {}, work)
    expect(appConfig().network.agentSubnetCidr).toBe("10.20.255.192/26")

    vpc.subnets.push({
      id: "subnet-0e1",
      zone: "us-east-1a",
      cidr: "10.20.255.128/25",
      free: 120,
      stack: "another-app",
    })
    await initApp(flags, () => {}, work)
    expect(appConfig().network.agentSubnetCidr).toBe("10.20.255.64/26")
  })

  it("sees a subnet on a later page of the answer of EC2", async () => {
    const vpc = userVpc()
    vpc.subnets.push({
      id: "subnet-0e1",
      zone: "us-east-1a",
      cidr: "10.20.255.128/25",
      free: 120,
    })
    world.vpcs.push(vpc)
    world.subnetPage = 2
    await initApp(
      {
        ...byo,
        vpcId: VPC_ID,
        privateSubnetIds: "subnet-0a2,subnet-0b2",
        certificateArn: CERT_ARN,
      },
      () => {},
      work,
    )
    expect(appConfig().network.agentSubnetCidr).toBe("10.20.255.64/26")
  })

  it("finds another range in a second run when the VPC lost the CIDR of the earlier one", async () => {
    const vpc = userVpc()
    vpc.cidr = "10.20.0.0/18"
    vpc.secondaryCidrs = ["10.21.0.0/24"]
    const full = {
      id: "subnet-0f0",
      zone: "us-east-1a",
      cidr: "10.20.0.0/18",
      free: 100,
    }
    vpc.subnets.push(full)
    world.vpcs.push(vpc)
    const flags = {
      ...byo,
      vpcId: VPC_ID,
      privateSubnetIds: "subnet-0a2,subnet-0b2",
      certificateArn: CERT_ARN,
    }
    await initApp(flags, () => {}, work)
    expect(appConfig().network.agentSubnetCidr).toBe("10.21.0.192/26")

    vpc.secondaryCidrs = []
    vpc.subnets = vpc.subnets.filter((subnet) => subnet !== full)
    await initApp(flags, () => {}, work)
    expect(appConfig().network.agentSubnetCidr).toBe("10.20.63.192/26")
  })

  it("puts first a private subnet in a zone with the instances of the agent tasks, and writes nothing when there is none", async () => {
    world.vpcs.push(userVpc())
    const flags = {
      ...byo,
      vpcId: VPC_ID,
      privateSubnetIds: "subnet-0a2,subnet-0b2",
      certificateArn: CERT_ARN,
    }
    world.agentZones = ["us-east-1c"]
    const none = await initApp(flags, () => {}, work)
    const network = none.checks.find((c) => c.id === "network.vpc")
    expect(network?.status).toBe("fail")
    expect(network?.detail).toContain("m8g.large (us-east-1c)")
    expect(existsSync(join(work, "ctxpipe-aws"))).toBe(false)

    world.agentZones = ["us-east-1b"]
    await initApp(flags, () => {}, work)
    expect(appConfig().network.privateSubnets).toMatchObject([
      { id: "subnet-0b2" },
      { id: "subnet-0a2" },
    ])

    // An earlier run chose the first one, and a deploy can have used it.
    world.agentZones = ["us-east-1a", "us-east-1b"]
    await initApp(flags, () => {}, work)
    expect(appConfig().network.privateSubnets).toMatchObject([
      { id: "subnet-0b2" },
      { id: "subnet-0a2" },
    ])
  })

  it("keeps the zone of a deployed stack, which holds its data and its agents", async () => {
    const vpc = userVpc()
    vpc.subnets.push({
      id: "subnet-0c2",
      zone: "us-east-1c",
      cidr: "10.20.48.0/20",
      free: 4000,
    })
    vpc.routeTables
      .find((table) => table.id === "rtb-0c0c")
      ?.subnets.push("subnet-0c2")
    world.vpcs.push(vpc)
    const flags = {
      ...byo,
      vpcId: VPC_ID,
      privateSubnetIds: "subnet-0a2,subnet-0b2",
      certificateArn: CERT_ARN,
    }
    await initApp(flags, () => {}, work)
    const earlier = appConfig()
    vpc.subnets.push({
      id: "subnet-0f1",
      zone: "us-east-1a",
      cidr: "10.20.255.192/27",
      free: 26,
      stack: earlier.stackName,
    })
    const out = await initApp(
      { ...flags, privateSubnetIds: "subnet-0b2,subnet-0c2" },
      () => {},
      work,
    )
    const network = out.checks.find((c) => c.id === "network.vpc")
    expect(network?.status).toBe("fail")
    expect(network?.detail).toContain("in us-east-1a, the Availability Zone")
    expect(appConfig()).toEqual(earlier)
  })

  it("takes the range and the zone of a deployed stack when the file is new, or changed by hand", async () => {
    const vpc = userVpc()
    world.vpcs.push(vpc)
    const flags = {
      ...byo,
      vpcId: VPC_ID,
      privateSubnetIds: "subnet-0a2,subnet-0b2",
      certificateArn: CERT_ARN,
    }
    await initApp(flags, () => {}, work)
    const config = appConfig()
    for (const [index, cidr] of [
      "10.20.255.192/27",
      "10.20.255.224/27",
    ].entries())
      vpc.subnets.push({
        id: `subnet-0f${index}`,
        zone: "us-east-1a",
        cidr,
        free: 26,
        stack: config.stackName,
      })
    // The second range is free, but a move to it stops the agent sessions.
    for (const agentSubnetCidr of ["10.20.255.128/25", "10.20.255.128/26"]) {
      writeFileSync(
        join(work, "ctxpipe-aws/ctxpipe.aws.json"),
        JSON.stringify({
          ...config,
          network: { ...config.network, agentSubnetCidr },
        }),
      )
      await initApp(flags, () => {}, work)
      expect(appConfig()).toEqual(config)
    }

    // Agent tasks could run in the other zone only, but the data is here.
    world.agentZones = ["us-east-1b"]
    rmSync(join(work, "ctxpipe-aws"), { recursive: true })
    await initApp(flags, () => {}, work)
    expect(appConfig()).toEqual(config)
  })

  it.each(["10.20.255.224/27", "10.20.255.200/26", "10.20.0.0/15"])(
    "finds another range when the construct refuses the earlier one: %s",
    async (agentSubnetCidr) => {
      world.vpcs.push(userVpc())
      const flags = {
        ...byo,
        vpcId: VPC_ID,
        privateSubnetIds: "subnet-0a2,subnet-0b2",
        certificateArn: CERT_ARN,
      }
      await initApp(flags, () => {}, work)
      const file = join(work, "ctxpipe-aws/ctxpipe.aws.json")
      const config = appConfig()
      writeFileSync(
        file,
        JSON.stringify({
          ...config,
          network: { ...config.network, agentSubnetCidr },
        }),
      )
      await initApp(flags, () => {}, work)
      expect(appConfig().network.agentSubnetCidr).toBe("10.20.255.192/26")
    },
  )

  it.each([
    ["is full", "10.20.0.0/18", "10.21.0.0/24", "10.21.0.192/26"],
    ["is public", "198.18.0.0/16", "100.64.0.0/24", "100.64.0.192/26"],
  ])(
    "takes the range of the agent sandboxes from a secondary CIDR when the primary one %s",
    async (_, cidr, secondary, expected) => {
      const vpc = userVpc()
      vpc.cidr = cidr
      vpc.secondaryCidrs = [secondary]
      vpc.subnets.push({
        id: "subnet-0f0",
        zone: "us-east-1a",
        cidr: "10.20.0.0/18",
        free: 100,
      })
      world.vpcs.push(vpc)
      const out = await initApp(
        {
          ...byo,
          vpcId: VPC_ID,
          privateSubnetIds: "subnet-0a2,subnet-0b2",
          certificateArn: CERT_ARN,
        },
        () => {},
        work,
      )
      expect(statuses(out.checks)["network.vpc"]).toBe("pass")
      expect(appConfig().network.agentSubnetCidr).toBe(expected)
    },
  )

  it("refuses an app folder whose ctxpipe.aws.json is not valid, and says what to do", async () => {
    mkdirSync(join(work, "ctxpipe-aws"))
    writeFileSync(join(work, "ctxpipe-aws/ctxpipe.aws.json"), "{")
    await expect(initApp(byo, () => {}, work)).rejects.toThrow(
      /ctxpipe\.aws\.json is not valid JSON.*Correct the file, or delete it/,
    )
    expect(world.calls).toEqual([])
  })

  it("writes nothing when the VPC of --vpc-id cannot hold the stack", async () => {
    const vpc = userVpc()
    vpc.routeTables = vpc.routeTables.filter((t) => t.id !== "rtb-0b0b")
    world.vpcs.push(vpc)
    const out = await initApp(
      { ...byo, vpcId: VPC_ID, privateSubnetIds: "subnet-0a2,subnet-0b2" },
      () => {},
      work,
    )
    expect(statuses(out.checks)).toEqual({
      "dns.zone": "skip",
      "network.vpc": "fail",
    })
    expect(existsSync(join(work, "ctxpipe-aws"))).toBe(false)
  })

  it("--allowed-cidrs writes each IPv4 CIDR once", async () => {
    await initApp(
      {
        ...byo,
        certificateArn: CERT_ARN,
        allowedCidrs: "203.0.113.0/24, 198.51.100.0/24,203.0.113.0/24",
      },
      () => {},
      work,
    )
    expect(appConfig().allowedCidrs).toEqual([
      "203.0.113.0/24",
      "198.51.100.0/24",
    ])
  })

  it.each([
    [{ vpcId: "my-vpc" }, /--vpc-id must be a VPC id/],
    [{ certificateArn: "arn:aws:iam::1:role/x" }, /--certificate-arn must be/],
    [{ allowedCidrs: "10.0.0.0/33" }, /--allowed-cidrs must be/],
    [{ allowedCidrs: "anywhere" }, /--allowed-cidrs must be/],
    [{ allowedCidrs: "2001:db8::/32" }, /--allowed-cidrs must be IPv4/],
    [{ privateSubnetIds: "subnet-0a2" }, /--private-subnet-ids must be/],
    [
      { vpcId: VPC_ID, privateSubnetIds: "my-subnet" },
      /--private-subnet-ids must be/,
    ],
  ])("refuses the flags %o before any AWS call", async (bad, message) => {
    await expect(initApp({ ...byo, ...bad }, () => {}, work)).rejects.toThrow(
      message,
    )
    expect(world.calls).toEqual([])
  })
})

// CTX-2079: init writes the decision model that the user chose; no provider
// is the default.
describe("ctxpipe aws init, the decision model", () => {
  it("writes the provider, the model and the base URL of the flags", async () => {
    server.use(
      hostedZones([{ id: "ZCHILD", name: "ctxpipe.example.com" }]),
      npmLatest("4.0.0"),
    )
    const out = await initApp(
      {
        ...flags,
        decisionProvider: "openai",
        decisionModel: "gpt-6-luna",
        decisionBaseUrl: "https://models.example.com/v1",
      },
      () => {},
      work,
    )
    expect(out.config?.decisionModel).toEqual({
      provider: "openai",
      model: "gpt-6-luna",
      baseUrl: "https://models.example.com/v1",
    })
  })

  it.each<[Record<string, string>, RegExp]>([
    [{ decisionProvider: "bedrock" }, /--decision-provider must be one of/],
    [{ decisionBaseUrl: "http://models.example.com" }, /--decision-base-url/],
    [{ decisionModel: " " }, /--decision-model must not be blank/],
    [
      { decisionBaseUrl: "https://user:pass@models.example.com/v1" },
      /--decision-base-url/,
    ],
  ])("refuses %o before any AWS call", async (bad, message) => {
    await expect(initApp({ ...flags, ...bad }, () => {}, work)).rejects.toThrow(
      message,
    )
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
      "--decision-provider",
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
