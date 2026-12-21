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

import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { runDeploy } from "../../src/aws/deploy.js"
import { exitCodeOf } from "../../src/aws/result.js"
import {
  ACCOUNT,
  awsHandlers,
  CERT_ARN,
  DOMAIN,
  GOOD_KEY,
  healthyWorld,
  json,
  jsonError,
  queryError,
  REGION,
  target,
  type World,
  writeApp,
  xml,
} from "./doctor/fake-aws.js"

/*
 * `ctxpipe aws deploy` against the fake account of the doctor tests, with
 * the writes of deploy and the evidence of a failed deploy added. The CDK
 * CLI is a fake `cdk` in the app folder, where `npm install` puts it; it
 * logs its arguments, and it fails when the test says so.
 */

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterAll(() => server.close())

const cluster = "Ctxpipe-Cluster-AB12"
const service = `arn:aws:ecs:${REGION}:${ACCOUNT}:service/${cluster}/Ctxpipe-Backend-CD34`
const targetGroup = `arn:aws:elasticloadbalancing:${REGION}:${ACCOUNT}:targetgroup/Ctxpi-Backe-EF56/0123456789abcdef`

let world: World
let home: string
let appDir: string
/** The writes of deploy: each AWS call that makes a resource, with its input. */
let writes: { call: string; input: Record<string, unknown> }[]
/** The new stack of a failed deploy: its resources, and its failed events. */
let failingStack:
  | {
      resources: NonNullable<World["stack"]>["resources"]
      failedEvents: { resource: string; reason: string }[]
    }
  | undefined
let stackEventReads: number

/** The writes of deploy and the reads of a failed deploy. A handler that returns nothing hands the request to the doctor fake. */
function deployHandlers() {
  const host = (name: string) => `https://${name}.${REGION}.amazonaws.com/`
  return [
    http.post(host("secretsmanager"), async ({ request }) => {
      if (target(request) !== "CreateSecret") return
      const input = (await request.clone().json()) as Record<string, unknown>
      writes.push({ call: "secretsmanager:CreateSecret", input })
      if (world.secret)
        return jsonError(
          {
            status: 400,
            type: "ResourceExistsException",
            message: "exists",
          },
          "application/x-amz-json-1.1",
        )
      world.secret = { value: String(input.SecretString), readable: true }
      return json({ ARN: "arn:secret", Name: input.Name })
    }),
    http.post(host("acm"), async ({ request }) => {
      if (target(request) !== "RequestCertificate") return
      const input = (await request.clone().json()) as Record<string, unknown>
      writes.push({ call: "acm:RequestCertificate", input })
      world.certificates.push({
        arn: CERT_ARN,
        domain: String(input.DomainName),
        status: "PENDING_VALIDATION",
      })
      return json({ CertificateArn: CERT_ARN })
    }),
    http.post(
      `https://email.${REGION}.amazonaws.com/v2/email/identities`,
      async ({ request }) => {
        const input = (await request.json()) as Record<string, unknown>
        writes.push({ call: "sesv2:CreateEmailIdentity", input })
        return HttpResponse.json({
          IdentityType: "EMAIL_ADDRESS",
          VerifiedForSendingStatus: false,
        })
      },
    ),
    http.post(host("cloudformation"), async ({ request }) => {
      const action = new URLSearchParams(await request.clone().text()).get(
        "Action",
      )
      if (action !== "DescribeStackEvents") return
      world.calls.push(`cloudformation:${action}`)
      // Deploy reads the events once before cdk deploy starts. After that,
      // the new stack of a failing deploy is there.
      stackEventReads += 1
      if (failingStack && stackEventReads > 1)
        world.stack = {
          status: "CREATE_IN_PROGRESS",
          resources: failingStack.resources,
        }
      if (!world.stack)
        return queryError(
          "ValidationError",
          "Stack with id Ctxpipe does not exist",
        )
      const now = new Date().toISOString()
      return xml(
        `<DescribeStackEventsResponse><DescribeStackEventsResult><StackEvents>${(
          failingStack?.failedEvents ?? []
        )
          .map(
            (e, index) =>
              `<member><StackId>s</StackId><EventId>e${index}</EventId><StackName>Ctxpipe</StackName><LogicalResourceId>${e.resource}</LogicalResourceId><ResourceStatus>CREATE_FAILED</ResourceStatus><ResourceStatusReason>${e.reason}</ResourceStatusReason><Timestamp>${now}</Timestamp></member>`,
          )
          .join(
            "",
          )}</StackEvents></DescribeStackEventsResult></DescribeStackEventsResponse>`,
      )
    }),
    http.post(host("ecs"), ({ request }) => {
      const action = target(request)
      world.calls.push(`ecs:${action}`)
      // The rollback of a new stack deletes the cluster and its tasks.
      if (existsSync(join(appDir, "rolled-back")))
        return jsonError(
          {
            status: 400,
            type: "ClusterNotFoundException",
            message: "Cluster not found.",
          },
          "application/x-amz-json-1.1",
        )
      if (action === "DescribeServices")
        return json({ services: [{ serviceName: "Backend", events: [] }] })
      if (action === "ListTasks") return json({ taskArns: ["t1"] })
      writeFileSync(join(appDir, "evidence-read"), "")
      return json({
        tasks: [
          {
            stoppedReason: "Essential container in task exited",
            containers: [{ name: "backend", exitCode: 1 }],
          },
        ],
      })
    }),
    http.post(host("elasticloadbalancing"), () => {
      world.calls.push("elasticloadbalancing:DescribeTargetHealth")
      return xml(
        "<DescribeTargetHealthResponse><DescribeTargetHealthResult><TargetHealthDescriptions><member><Target><Id>10.0.1.5</Id><Port>3000</Port></Target><TargetHealth><State>unhealthy</State><Reason>Target.FailedHealthChecks</Reason></TargetHealth></member></TargetHealthDescriptions></DescribeTargetHealthResult></DescribeTargetHealthResponse>",
      )
    }),
  ]
}

/**
 * The CDK CLI. A failed deploy waits until deploy read the stopped tasks
 * (at most 10 s), then rolls back: after that, the cluster is gone.
 */
const FAKE_CDK = `#!/bin/sh
echo "cdk $*" >> "$FAKE_CDK_LOG"
case "$1" in
  bootstrap) exit 0 ;;
  deploy)
    if [ -n "$FAKE_CDK_FAIL" ]; then
      i=0
      while [ ! -f evidence-read ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done
      touch rolled-back
      echo "$FAKE_CDK_FAIL" >&2
      exit 1
    fi
    if [ -n "$FAKE_CDK_OUTPUTS" ]; then
      printf '%s' "$FAKE_CDK_OUTPUTS" > cdk-outputs.json
    else
      echo '{"Ctxpipe":{"Origin":"https://ctxpipe.example.com"}}' > cdk-outputs.json
    fi
    exit 0 ;;
esac
exit 2
`

beforeEach(() => {
  world = healthyWorld()
  writes = []
  failingStack = undefined
  stackEventReads = 0
  server.resetHandlers(...deployHandlers(), ...awsHandlers(world))
  home = mkdtempSync(join(tmpdir(), "ctxpipe-deploy-"))
  mkdirSync(join(home, ".aws"))
  writeFileSync(join(home, ".aws/config"), "")
  writeFileSync(join(home, ".aws/credentials"), "")
  appDir = join(home, "ctxpipe-aws")
  writeApp(appDir)
  mkdirSync(join(appDir, "node_modules/.bin"))
  writeFileSync(join(appDir, "node_modules/.bin/cdk"), FAKE_CDK)
  chmodSync(join(appDir, "node_modules/.bin/cdk"), 0o755)
  vi.unstubAllEnvs()
  vi.stubEnv("HOME", home)
  vi.stubEnv("AWS_CONFIG_FILE", join(home, ".aws/config"))
  vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(home, ".aws/credentials"))
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAFAKE")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fake-secret")
  vi.stubEnv("FAKE_CDK_LOG", join(home, "cdk.log"))
  vi.stubEnv("npm_config_update_notifier", "false")
  for (const name of [
    "AWS_SESSION_TOKEN",
    "AWS_CREDENTIAL_EXPIRATION",
    "AWS_PROFILE",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "DECISION_MODEL_API_KEY",
    "FAKE_CDK_FAIL",
    "FAKE_CDK_OUTPUTS",
  ])
    vi.stubEnv(name, undefined)
})

const cdkCalls = () => {
  const log = join(home, "cdk.log")
  return existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
    : []
}

async function deploy() {
  const progress: string[] = []
  const output = await runDeploy({ yes: true, dir: appDir }, (message) =>
    progress.push(message),
  )
  return { output, progress, statuses: statuses(output.checks) }
}

const statuses = (checks: { id: string; status: string }[]) =>
  Object.fromEntries(checks.map((c) => [c.id, c.status]))

const deployArgs =
  "cdk deploy Ctxpipe --require-approval never --tags ctxpipe:stack=Ctxpipe --outputs-file cdk-outputs.json"

describe("ctxpipe aws deploy", () => {
  it("without --yes, exits 3 with the approval question and changes nothing", () => {
    const bin = join(
      dirname(fileURLToPath(import.meta.url)),
      "../../bin/ctxpipe.js",
    )
    const result = spawnSync(
      process.execPath,
      [bin, "aws", "deploy", "--dir", appDir, "--json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    )
    expect(result.status).toBe(3)
    const out = JSON.parse(result.stdout)
    expect(out).toMatchObject({ command: "deploy", exitCode: 3 })
    expect(out.missing).toEqual([
      {
        flag: "--yes",
        ask: expect.stringContaining("Do you approve the deploy"),
      },
    ])
    expect(cdkCalls()).toEqual([])
  })

  it("on a ready account, runs doctor twice and then cdk deploy with the stack tag", async () => {
    const { output, statuses } = await deploy()
    expect(exitCodeOf(output.checks)).toBe(0)
    expect(statuses["cdk.deploy"]).toBe("pass")
    expect(output.outputsFile).toBe(join(appDir, "cdk-outputs.json"))
    expect(existsSync(join(appDir, "cdk-outputs.json"))).toBe(true)
    expect(cdkCalls()).toEqual([deployArgs])
    expect(writes).toEqual([])
    expect(
      world.calls.filter((call) => call === "sts:GetCallerIdentity"),
    ).toHaveLength(2)
  })

  it.each([
    [
      "fail",
      (w: World) => {
        w.auroraVersions = []
      },
      "aurora.version",
      1,
    ],
    [
      "needs_person",
      (w: World) => {
        w.secret = undefined
      },
      "decision.key",
      2,
    ],
  ])(
    "stops before any change when doctor gives %s",
    async (status, change, id, exitCode) => {
      change(world)
      const { output, statuses } = await deploy()
      expect(statuses[id]).toBe(status)
      expect(exitCodeOf(output.checks)).toBe(exitCode)
      expect(cdkCalls()).toEqual([])
      expect(writes).toEqual([])
    },
  )

  it("does each byDeploy fix in order, then deploys; it never prints the key", async () => {
    world.secret = undefined
    vi.stubEnv("DECISION_MODEL_API_KEY", GOOD_KEY)
    world.ses.production = false
    world.bootstrapVersion = undefined

    const { output, progress, statuses } = await deploy()

    expect(writes).toEqual([
      {
        call: "secretsmanager:CreateSecret",
        input: expect.objectContaining({
          Name: "ctxpipe/Ctxpipe/decision-model-api-key/openrouter",
          SecretString: GOOD_KEY,
          Tags: [{ Key: "ctxpipe:stack", Value: "Ctxpipe" }],
        }),
      },
      {
        call: "sesv2:CreateEmailIdentity",
        input: {
          EmailIdentity: "admin@person.test",
          Tags: [{ Key: "ctxpipe:stack", Value: "Ctxpipe" }],
        },
      },
    ])
    expect(cdkCalls()).toEqual(["cdk bootstrap", deployArgs])
    expect(statuses).toMatchObject({
      "deploy.decisionKey": "pass",
      "deploy.sesAdmin": "warn",
      "deploy.bootstrap": "pass",
      // The second doctor run tests the new secret.
      "decision.key": "pass",
      "cdk.deploy": "pass",
    })
    const admin = output.checks.find((c) => c.id === "deploy.sesAdmin")
    expect(admin?.fix?.say).toContain("verification link")
    expect(JSON.stringify(output)).not.toContain(GOOD_KEY)
    expect(progress.join("\n")).not.toContain(GOOD_KEY)
  })

  it("makes no SES identity for an admin address in the sender domain", async () => {
    writeApp(appDir, { adminEmail: "admin@example.com" })
    world.ses.production = false
    const { statuses } = await deploy()
    expect(writes).toEqual([])
    expect(statuses["deploy.sesAdmin"]).toBeUndefined()
    expect(statuses["cdk.deploy"]).toBe("pass")
  })

  it("stops when a fix fails, and does not print the key in the error", async () => {
    world.secret = undefined
    vi.stubEnv("DECISION_MODEL_API_KEY", GOOD_KEY)
    server.use(
      http.post(
        `https://secretsmanager.${REGION}.amazonaws.com/`,
        ({ request }) =>
          target(request) === "CreateSecret"
            ? jsonError(
                {
                  status: 400,
                  type: "AccessDeniedException",
                  message: `not authorized to create a secret with ${GOOD_KEY}`,
                },
                "application/x-amz-json-1.1",
              )
            : undefined,
      ),
    )
    const { output, statuses } = await deploy()
    expect(statuses["deploy.decisionKey"]).toBe("fail")
    expect(exitCodeOf(output.checks)).toBe(1)
    expect(cdkCalls()).toEqual([])
    expect(JSON.stringify(output)).not.toContain(GOOD_KEY)
  })

  it("on a failed deploy, reads the evidence before the rollback removes it, and maps the known cause to its check", async () => {
    vi.stubEnv(
      "FAKE_CDK_FAIL",
      "❌  Ctxpipe failed: _ToolkitError: The stack named Ctxpipe failed creation",
    )

    failingStack = {
      resources: [
        { type: "AWS::ECS::Cluster", physicalId: cluster },
        { type: "AWS::ECS::Service", physicalId: service },
        {
          type: "AWS::ElasticLoadBalancingV2::TargetGroup",
          physicalId: targetGroup,
        },
      ],
      failedEvents: [
        {
          resource: "CtxPipeDataPlaneDatabaseF6608C64",
          reason:
            "Resource handler returned message: &quot;Cannot find version 16.4 for aurora-postgresql (Service: Rds, Status Code: 400)&quot;",
        },
      ],
    }

    const { output, statuses } = await deploy()

    expect(statuses["cdk.deploy"]).toBe("fail")
    expect(exitCodeOf(output.checks)).toBe(1)
    expect(output.failure?.evidence).toEqual({
      stackEvents: [
        expect.stringContaining(
          'CtxPipeDataPlaneDatabaseF6608C64 CREATE_FAILED: Resource handler returned message: "Cannot find version 16.4',
        ),
      ],
      services: [
        {
          service: "Backend",
          events: [],
          stoppedTasks: [
            {
              reason: "Essential container in task exited",
              containers: ["backend exit 1"],
            },
          ],
        },
      ],
      targets: [
        "targetgroup/Ctxpi-Backe-EF56/0123456789abcdef 10.0.1.5:3000 unhealthy Target.FailedHealthChecks",
      ],
    })
    expect(output.failure?.causes.map((c) => c.check)).toEqual([
      "aurora.version",
    ])
    const deployCheck = output.checks.find((c) => c.id === "cdk.deploy")
    expect(deployCheck?.fix?.say).toContain("aurora.version")
    expect(deployCheck?.detail).toContain("failed creation")
  })
})

describe("ctxpipe aws deploy with external DNS", () => {
  const appConfig = () =>
    JSON.parse(readFileSync(join(appDir, "ctxpipe.aws.json"), "utf8"))
  beforeEach(() => {
    writeApp(appDir, { hostedZoneId: undefined, hostedZoneName: undefined })
  })

  it("requests the certificate with the stack tag, writes its ARN, and stops for the validation record", async () => {
    const { output, statuses } = await deploy()
    expect(writes).toEqual([
      {
        call: "acm:RequestCertificate",
        input: expect.objectContaining({
          DomainName: DOMAIN,
          ValidationMethod: "DNS",
          Tags: [{ Key: "ctxpipe:stack", Value: "Ctxpipe" }],
        }),
      },
    ])
    expect(appConfig().certificateArn).toBe(CERT_ARN)
    expect(statuses["deploy.certificate"]).toBe("pass")
    const validation = output.checks.find((c) => c.id === "dns.certificate")
    expect(validation?.status).toBe("needs_person")
    expect(validation?.fix?.say).toContain("acm-validations.aws")
    expect(exitCodeOf(output.checks)).toBe(2)
    expect(cdkCalls()).toEqual([])
  })

  it("writes the ARN of an issued certificate that covers the domain, and requests none", async () => {
    world.certificates = [{ arn: CERT_ARN, domain: DOMAIN, status: "ISSUED" }]
    const { statuses } = await deploy()
    expect(writes).toEqual([])
    expect(appConfig().certificateArn).toBe(CERT_ARN)
    expect(statuses["dns.certificate"]).toBe("pass")
    expect(cdkCalls()).toEqual([deployArgs])
  })

  it("after the deploy, needs a person for the records of DnsRecords", async () => {
    writeApp(appDir, {
      hostedZoneId: undefined,
      hostedZoneName: undefined,
      certificateArn: CERT_ARN,
    })
    world.certificates = [{ arn: CERT_ARN, domain: DOMAIN, status: "ISSUED" }]
    const records = [
      {
        name: DOMAIN,
        type: "CNAME",
        value: "Ctxpi-Alb-1.us-east-1.elb.amazonaws.com",
      },
      {
        name: `tok1._domainkey.${DOMAIN}`,
        type: "CNAME",
        value: "tok1.dkim.amazonses.com",
      },
    ]
    vi.stubEnv(
      "FAKE_CDK_OUTPUTS",
      JSON.stringify({
        Ctxpipe: {
          CtxPipeOutputsDnsRecords1A2B3C4D: JSON.stringify(records),
        },
      }),
    )
    const { output, statuses } = await deploy()
    expect(statuses["cdk.deploy"]).toBe("pass")
    expect(statuses["dns.records"]).toBe("needs_person")
    expect(output.dnsRecords).toEqual(records)
    const say = output.checks.find((c) => c.id === "dns.records")?.fix?.say
    expect(say).toContain(
      `CNAME ${DOMAIN} → Ctxpi-Alb-1.us-east-1.elb.amazonaws.com`,
    )
    expect(say).toContain("tok1.dkim.amazonses.com")
    expect(exitCodeOf(output.checks)).toBe(2)
  })
})
