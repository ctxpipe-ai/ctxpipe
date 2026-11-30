/**
 * Records the AWS answers that `ctxpipe aws verify` reads from a live stack,
 * for the msw fake of the verify tests (`recorded.json` beside this file).
 * It runs verify itself: msw lets each request through to AWS and keeps the
 * answer. It writes the answers in their wire format, with these values
 * replaced: each account id, each IPv4 address, the domain of the stack,
 * the admin address and the stack name. It stops when an answer holds a
 * secret value. It makes read calls only (those of verify).
 *
 * Usage (from the repository root, with a valid AWS session):
 *   pnpm --filter @ctxpipe/aws-cdk-self-host exec tsx \
 *     ../../packages/cli/test/aws/verify/record-answers.ts \
 *     --stack-name <name> --region us-east-1 --profile <profile> \
 *     --domain <domain of the stack> --admin-email <address>
 */

import { writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { setupServer } from "msw/node"

import { runVerify } from "../../../src/aws/verify/index.js"
import { awsCall } from "./fake-aws.js"

/** One recorded AWS answer. */
export interface RecordedAnswer {
  /** The service and the operation, for example `ecs:DescribeServices`. */
  call: string
  /** The body of the request (query parameters or JSON), with the values replaced. */
  request: string
  status: number
  contentType: string
  /** The error type of a JSON or REST error answer. */
  errorType?: string
  body: string
}

/** The values that the tests use instead of the values of the live stack. */
const FAKE = {
  account: "111122223333",
  domain: "ctxpipe.example.com",
  admin: "admin@person.test",
  stackName: "Ctxpipe",
}

function flag(name: string): string {
  const index = process.argv.indexOf(name)
  const value = index >= 0 ? process.argv[index + 1] : undefined
  if (!value) throw new Error(`Give ${name}.`)
  return value
}

async function main(): Promise<void> {
  const stackName = flag("--stack-name")
  const region = flag("--region")
  const profile = flag("--profile")
  const domain = flag("--domain")
  const adminEmail = flag("--admin-email")

  // Each distinct IPv4 address gets its own fake address, in order.
  const addresses = new Map<string, string>()
  const sanitize = (text: string) =>
    text
      .replaceAll(/\b\d{12}\b/g, FAKE.account)
      .replaceAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (ip) => {
        let fake = addresses.get(ip)
        if (!fake) {
          fake = `10.0.${addresses.size + 1}.${(addresses.size + 1) * 10}`
          addresses.set(ip, fake)
        }
        return fake
      })
      .replaceAll(adminEmail, FAKE.admin)
      .replaceAll(domain, FAKE.domain)
      .replaceAll(stackName, FAKE.stackName)

  const bodies = new Map<string, Promise<string>>()
  const answers: Promise<RecordedAnswer | undefined>[] = []
  const server = setupServer()
  server.events.on("request:start", ({ request, requestId }) => {
    bodies.set(requestId, request.clone().text())
  })
  server.events.on("response:bypass", ({ request, requestId, response }) => {
    if (!new URL(request.url).hostname.endsWith(".amazonaws.com")) return
    const copy = response.clone()
    answers.push(
      (async () => {
        const body = await copy.text()
        if (/SecretString|SecretBinary|"SecretAccessKey"/.test(body))
          throw new Error(
            `The answer of ${request.url} holds a secret value; nothing is written.`,
          )
        const errorType = copy.headers.get("x-amzn-errortype") ?? undefined
        const sent = (await bodies.get(requestId)) ?? ""
        return {
          call: sanitize(awsCall(request, sent)),
          request: sanitize(sent),
          status: copy.status,
          contentType: copy.headers.get("content-type") ?? "",
          ...(errorType ? { errorType: errorType.split(":")[0] } : {}),
          body: sanitize(body),
        }
      })(),
    )
  })
  server.listen({ onUnhandledFrame: "bypass" })
  let result
  try {
    result = await runVerify(
      { stackName, region, profile, adminEmail },
      (line) => process.stderr.write(`${line}\n`),
    )
  } finally {
    server.close()
  }
  const recorded = (await Promise.all(answers)).filter(
    (answer): answer is RecordedAnswer => answer !== undefined,
  )
  const out = join(dirname(fileURLToPath(import.meta.url)), "recorded.json")
  writeFileSync(out, `${JSON.stringify(recorded, null, 2)}\n`)
  process.stderr.write(
    `Wrote ${recorded.length} answers to ${out}.\nThe checks of verify:\n${result.checks.map((c) => `  ${c.status} ${c.id}: ${sanitize(c.detail)}`).join("\n")}\n`,
  )
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`)
  process.exitCode = 1
})
