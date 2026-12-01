/**
 * Records the AWS answers that `ctxpipe aws verify` reads from a live stack,
 * for the msw fake of the verify tests (`recorded.json` beside this file).
 * It runs verify itself: msw lets each request through to AWS and keeps the
 * answer of each AWS service that verify calls (not the SSO portal or the
 * SSO token service, whose answers hold credentials). It writes the answers
 * in their wire format, with these values replaced: each account id, each
 * access key id, each page token, each IPv4 address, the role and the
 * session name or the user of the caller (the sign-in of a person), each
 * hosted zone id, the domain of the stack, its zone and its first label, the
 * admin address and the stack name. It stops when a request or an answer holds a secret value
 * or credentials. It makes read calls only (those of verify).
 *
 * Usage (from the repository root, with a valid AWS session):
 *   pnpm --filter @ctxpipe/aws-cdk-self-host exec tsx \
 *     ../../packages/cli/test/aws/verify/record-answers.ts \
 *     --stack-name <name> --region us-east-1 --profile <profile> \
 *     --domain <domain of the stack> --admin-email <address> [--out <file name>]
 *
 * `--out` (default `recorded.json`) records another run into another file,
 * for example a stack name that no stack has, for its real error answer.
 */

import { writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { setupServer } from "msw/node"

import { runVerify } from "../../../src/aws/verify/index.js"
import { type Recorded, awsCall } from "./fake-aws.js"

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
  // The values that the tests use instead of the values of the live stack.
  const FAKE = {
    account: "111122223333",
    domain: "ctxpipe.example.com",
    admin: "admin@person.test",
    stackName: "Ctxpipe",
  }

  // Each distinct value gets the next numbered fake, the same each time.
  const numberedFakes = (fake: (n: number) => string) => {
    const fakes = new Map<string, string>()
    return (value: string) => {
      if (!fakes.has(value)) fakes.set(value, fake(fakes.size + 1))
      return fakes.get(value) ?? ""
    }
  }
  // Each distinct IPv4 address gets its own fake address, in order.
  const fakeAddress = numberedFakes((n) => `10.0.${n}.${n * 10}`)
  // A page token is long random text; the secret scan reads it as a secret.
  // The request of the next page sends the same token URL-encoded.
  const fakePageToken = numberedFakes((n) => `recorded-page-token-${n}`)
  const [label = "", ...zone] = domain.split(".")
  // A stack name holds only letters, digits and hyphens (CloudFormation).
  const stackPrefix = new RegExp(
    `\\b(?:${Array.from(
      { length: Math.max(stackName.length - 11, 1) },
      (_, i) => stackName.slice(0, stackName.length - i),
    ).join("|")})-`,
    "gi",
  )
  const sanitize = (text: string) =>
    text
      .replaceAll(/\b\d{12}\b/g, FAKE.account)
      .replaceAll(
        /assumed-role\/[^/<"\s]+\/[^<"\s]+/g,
        "assumed-role/Admin/person",
      )
      .replaceAll(/:user\/[^<"\s]+/g, ":user/person")
      // An access key id also holds the account id.
      .replaceAll(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "recorded-access-key-id")
      .replaceAll(
        /<NextToken>([^<]+)<\/NextToken>/g,
        (_, token: string) => `<NextToken>${fakePageToken(token)}</NextToken>`,
      )
      .replaceAll(
        /\bNextToken=([^&\s]+)/g,
        (_, token: string) =>
          `NextToken=${fakePageToken(decodeURIComponent(token))}`,
      )
      .replaceAll(
        /"([nN]extToken)"(\s*):(\s*)"([^"]+)"/g,
        (_, key: string, a: string, b: string, token: string) =>
          `"${key}"${a}:${b}"${fakePageToken(token)}"`,
      )
      // A Route 53 hosted zone id.
      .replaceAll(/\bZ[0-9A-Z]{12,31}\b/g, "Z0FAKEZONE")
      .replaceAll(
        /<UserId>[^<]*<\/UserId>/g,
        "<UserId>AROAEXAMPLE:person</UserId>",
      )
      .replaceAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, fakeAddress)
      // The host name of an EC2 instance holds its address: ip-10-0-2-198.
      .replaceAll(
        /\bip-(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})\b/g,
        (_, a, b, c, d) =>
          `ip-${fakeAddress(`${a}.${b}.${c}.${d}`).replaceAll(".", "-")}`,
      )
      .replaceAll(adminEmail, FAKE.admin)
      .replaceAll(domain, FAKE.domain)
      .replaceAll(zone.join("."), "example.com")
      .replaceAll(stackName, FAKE.stackName)
      .replaceAll(stackName.replaceAll("-", ""), FAKE.stackName)
      // CloudFormation cuts the stack name in a generated physical name.
      .replaceAll(stackPrefix, `${FAKE.stackName}-`)
      .replaceAll(label, "ctxpipe")

  const bodies = new Map<string, Promise<string>>()
  const answers: Promise<Recorded>[] = []
  const server = setupServer()
  server.events.on("request:start", ({ request, requestId }) => {
    bodies.set(requestId, request.clone().text())
  })
  server.events.on("response:bypass", ({ request, requestId, response }) => {
    // The regional API of a service that verify calls, for example
    // ecs.us-east-1.amazonaws.com.
    if (
      !/^(?:sts|cloudformation|ecs|autoscaling|servicediscovery|ssm|email)\.[a-z0-9-]+\.amazonaws\.com$/.test(
        new URL(request.url).hostname,
      )
    )
      return
    const copy = response.clone()
    answers.push(
      (async () => {
        const body = await copy.text()
        const sent = (await bodies.get(requestId)) ?? ""
        if (
          /SecretString|SecretBinary|SecretAccessKey|SessionToken|accessToken|refreshToken|clientSecret|idToken/i.test(
            `${sent}\n${body}`,
          )
        )
          throw new Error(
            `The call ${request.url} holds a secret value; nothing is written.`,
          )
        const errorType = copy.headers.get("x-amzn-errortype") ?? undefined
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
  const recorded = await Promise.all(answers)
  const name = process.argv.includes("--out") ? flag("--out") : "recorded.json"
  if (!/^[\w.-]+\.json$/.test(name)) throw new Error("--out takes a file name")
  const out = join(dirname(fileURLToPath(import.meta.url)), name)
  writeFileSync(out, `${JSON.stringify(recorded, null, 2)}\n`)
  process.stderr.write(
    `Wrote ${recorded.length} answers to ${out}.\nThe checks of verify:\n${result.checks.map((c) => `  ${c.status} ${c.id}: ${sanitize(c.detail)}`).join("\n")}\n`,
  )
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`)
  process.exitCode = 1
})
