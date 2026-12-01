import {
  type CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation"
import {
  GetEmailIdentityCommand,
  type SESv2Client,
} from "@aws-sdk/client-sesv2"

import { type RunRecord, stackRecords } from "./cloudflare-dns"

/*
 * The stack side of a run with external DNS: the records that the stack
 * asks the DNS admin for, and the SES identity that waits for its DKIM
 * records.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The records of the stack output `DnsRecords`; none when the stack has no such output. */
export async function stackDnsRecords(
  cfn: CloudFormationClient,
  stackName: string,
  domain: string,
): Promise<RunRecord[]> {
  const outputs =
    (await cfn.send(new DescribeStacksCommand({ StackName: stackName })))
      .Stacks?.[0]?.Outputs ?? []
  // CDK prefixes the key with the path of the output (`CtxPipeOutputsDnsRecords…`).
  const output = outputs.find((o) => o.OutputKey?.includes("DnsRecords"))
  return output?.OutputValue ? stackRecords(output.OutputValue, domain) : []
}

/** Waits until SES finds the DKIM records of `domain`: the stack sends mail from it. */
export async function waitForDkim(
  ses: SESv2Client,
  domain: string,
): Promise<void> {
  const minutes = 30
  const deadline = Date.now() + minutes * 60_000
  for (;;) {
    const identity = await ses.send(
      new GetEmailIdentityCommand({ EmailIdentity: domain }),
    )
    const status = identity.DkimAttributes?.Status
    if (identity.VerifiedForSendingStatus && status === "SUCCESS") return
    if (status === "FAILED")
      throw new Error(`SES DKIM of ${domain} failed: the records are wrong.`)
    if (Date.now() > deadline)
      throw new Error(
        `SES found no DKIM records of ${domain} in ${minutes} min (${status}).`,
      )
    console.log(`Waiting: SES DKIM of ${domain} (${status})…`)
    await sleep(20_000)
  }
}
