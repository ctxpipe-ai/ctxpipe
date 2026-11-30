// A fake AWS account for the verify tests: msw replays the AWS answers that
// `record-answers.ts` recorded from a live release-test stack (2026-12-01,
// `@ctxpipe/aws-cdk` canary after an upgrade from 3.2.0, size small, SES in
// the sandbox). Each request gets the recorded answer of the same call and
// the same request body.
//
// - recorded.json: a working deploy; verify passed each check.
// - recorded-no-stack.json: the answer for a stack name that no stack has.
// - recorded-no-identity.json: the answers for an admin address that is not
//   an SES identity, and its domain.
//
// A test edits a recorded answer only for a state that the live stack did
// not show (a replacement host, a denied call, a pending SES link). Mark
// each such edit "hand-written" in the test.

import { HttpResponse, http } from "msw"

import noIdentity from "./recorded-no-identity.json" with { type: "json" }
import noStack from "./recorded-no-stack.json" with { type: "json" }
import working from "./recorded.json" with { type: "json" }

export const REGION = "us-east-1"
export const ORIGIN = "https://ctxpipe.example.com"
export const ADMIN = "admin@person.test"
/** The instance and the address of each host of the recorded stack. */
export const KNOWLEDGE = { instance: "i-02191af701aa2e334", ip: "10.0.4.40" }
export const SANDBOX = { instance: "i-0689405e045523c06", ip: "10.0.3.30" }
export const SANDBOX_OUTPUT =
  "CtxPipeOutputsSandboxHostAutoScalingGroupName28465E46"
export const APP_URL_OUTPUT = "CtxPipeOutputsAppUrlD312BE55"

export interface Answer {
  status: number
  contentType: string
  errorType?: string
  body: string
}

/** One recorded AWS answer (record-answers.ts). */
export interface Recorded extends Answer {
  /** The service and the operation, for example `ecs:DescribeServices`. */
  call: string
  /** The body of the request (query parameters or JSON), with the values replaced. */
  request: string
}

interface Edit {
  call: string
  /** Edit only the answers whose request holds this text. */
  request?: string
  edit: (answer: Answer) => Answer
}

export interface World {
  /** Each AWS call of the run. */
  calls: string[]
  edits: Edit[]
}

export function recordedWorld(): World {
  return { calls: [], edits: [] }
}

/** Edits the recorded answer of `call`; with `request`, only for a request body that holds it. */
export function edit(
  world: World,
  call: string,
  change: (answer: Answer) => Answer,
  request?: string,
): void {
  world.edits.push({ call, request, edit: change })
}

function answerOf(answers: Recorded[], call: string): Answer {
  const found = answers.find((a) => a.call === call)
  if (!found) throw new Error(`No recorded answer of ${call}`)
  return found
}

/** The recorded answer of a stack name that no stack has (ValidationError). */
export const NO_STACK = answerOf(noStack, "cloudformation:DescribeStacks")

/** The recorded answer of an address that is no SES identity (NotFoundException). */
export const NO_IDENTITY = answerOf(
  noIdentity,
  `email:GetEmailIdentity ${ADMIN}`,
)

/** The recorded answer of the verified SES identity of the admin address. */
export const VERIFIED_IDENTITY = answerOf(
  working,
  `email:GetEmailIdentity ${ADMIN}`,
)

/** Hand-written: an AWS error answer of the JSON protocol. */
export function jsonError(type: string, message: string): Answer {
  return {
    status: 400,
    contentType: "application/x-amz-json-1.1",
    errorType: type,
    body: JSON.stringify({ __type: type, message }),
  }
}

/** Hand-written: an AWS error answer of the query protocol (STS, CloudFormation, Auto Scaling). */
export function queryError(
  code: string,
  message: string,
  status = 400,
): Answer {
  return {
    status,
    contentType: "text/xml",
    body: `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>1</RequestId></ErrorResponse>`,
  }
}

/** The answer with its JSON body changed. */
export function editJson(
  answer: Answer,
  change: (body: Record<string, unknown>) => void,
): Answer {
  const body = JSON.parse(answer.body) as Record<string, unknown>
  change(body)
  return { ...answer, body: JSON.stringify(body) }
}

/** The answer with the text of the first `<tag>` element of its XML body changed. */
export function editXml(answer: Answer, tag: string, value: string): Answer {
  return {
    ...answer,
    body: answer.body.replace(
      new RegExp(`<${tag}>[^<]*</${tag}>`),
      `<${tag}>${value}</${tag}>`,
    ),
  }
}

/** The answer of DescribeStacks with no output `key`. */
export function dropOutput(answer: Answer, key: string): Answer {
  return {
    ...answer,
    body: answer.body.replace(
      new RegExp(
        `<member>\\s*<OutputKey>${key}</OutputKey>[\\s\\S]*?</member>`,
      ),
      "",
    ),
  }
}

/**
 * The answer of DescribeAutoScalingGroups with these instances, each a copy
 * of the recorded instance with another id, state and health.
 */
export function withInstances(
  answer: Answer,
  instances: { id: string; state: string; health: string }[],
): Answer {
  const recorded =
    /<Instances>\s*(<member>[\s\S]*?<\/member>)\s*<\/Instances>/.exec(
      answer.body,
    )?.[1]
  if (!recorded) throw new Error("the recorded group has no instance")
  const members = instances.map((i) =>
    recorded
      .replace(/<InstanceId>[^<]*</, `<InstanceId>${i.id}<`)
      .replace(/<LifecycleState>[^<]*</, `<LifecycleState>${i.state}<`)
      .replace(/<HealthStatus>[^<]*</, `<HealthStatus>${i.health}<`),
  )
  return {
    ...answer,
    body: answer.body.replace(
      /<Instances>[\s\S]*?<\/Instances>/,
      `<Instances>${members.join("")}</Instances>`,
    ),
  }
}

/**
 * The service and the operation of an AWS request, from its X-Amz-Target,
 * its Action or its REST path, for example `ecs:DescribeServices`. The
 * recorder of the answers (record-answers.ts) uses it too.
 */
export function awsCall(request: Request, body: string): string {
  const url = new URL(request.url)
  const service = url.hostname.split(".")[0] ?? url.hostname
  const operation = request.headers.get("x-amz-target")?.split(".").pop()
  if (operation) return `${service}:${operation}`
  const action = new URLSearchParams(body).get("Action")
  if (action) return `${service}:${action}`
  if (url.pathname === "/v2/email/account") return `${service}:GetAccount`
  if (url.pathname.startsWith("/v2/email/identities/"))
    return `${service}:GetEmailIdentity ${decodeURIComponent(url.pathname.split("/").pop() ?? "")}`
  return `${service}:${request.method} ${url.pathname}`
}

/**
 * The handlers of the fake account. Without an edit, the answers of a
 * working deploy, except the SES identities: a test of a missing identity
 * gets the recorded NotFoundException of the address and of its domain.
 */
export function awsHandlers(world: World, identities: "verified" | "none") {
  const answers: Recorded[] =
    identities === "verified"
      ? working
      : [
          ...noIdentity.filter((a) => a.call.startsWith("email:GetEmail")),
          ...working,
        ]
  return [
    http.all(
      new RegExp(`^https://[a-z0-9-]+\\.${REGION}\\.amazonaws\\.com/`),
      async ({ request }) => {
        const body = await request.text()
        const call = awsCall(request, body)
        world.calls.push(call)
        const edits = world.edits.filter(
          (e) =>
            e.call === call &&
            (e.request === undefined || body.includes(e.request)),
        )
        // The recorded answer of the same request; an edit may also take
        // the answer of the same call for a request that the stack did not get.
        const recorded =
          answers.find((a) => a.call === call && a.request === body) ??
          (edits.length > 0 ? answers.find((a) => a.call === call) : undefined)
        if (!recorded && edits.length === 0)
          return HttpResponse.text(`No recorded answer of ${call}: ${body}`, {
            status: 599,
          })
        // An edit of a call that the stack did not get gives its own answer.
        const answer = edits.reduce<Answer>(
          (a, e) => e.edit(a),
          recorded ?? { status: 599, contentType: "text/plain", body: "" },
        )
        return new HttpResponse(answer.body, {
          status: answer.status,
          headers: {
            "content-type": answer.contentType,
            ...(answer.errorType
              ? { "x-amzn-errortype": answer.errorType }
              : {}),
          },
        })
      },
    ),
  ]
}
