import { spawn } from "node:child_process"

import {
  CreateEmailIdentityCommand,
  DeleteEmailIdentityCommand,
  GetEmailIdentityCommand,
  type SESv2Client,
} from "@aws-sdk/client-sesv2"

import { errorName } from "../aws"

/*
 * The test inbox and the SES sandbox. A test account of the release test has
 * an address of an inbox that a command can read. In the SES sandbox, the
 * stack can send only to a verified address, so the run verifies each test
 * address as an SES identity first, and deletes it in the teardown.
 *
 * The inbox command gets `<address> --link <url prefix> --timeout <seconds>`
 * and prints the first link of the newest mail to the address that starts
 * with the prefix (for example `factory inbox wait`).
 */

type Inbox = {
  /** The first link to `address` that starts with `prefix`. */
  waitForLink: (
    address: string,
    prefix: string,
    timeoutSeconds: number,
  ) => Promise<string>
}

export function commandInbox(command: string): Inbox {
  const [program, ...base] = command.split(" ").filter(Boolean)
  if (!program) throw new Error("The inbox command is empty.")
  return {
    waitForLink: (address, prefix, timeoutSeconds) =>
      new Promise((resolve, reject) => {
        const child = spawn(
          program,
          [
            ...base,
            address,
            "--link",
            prefix,
            "--timeout",
            String(timeoutSeconds),
          ],
          { stdio: ["ignore", "pipe", "inherit"] },
        )
        let out = ""
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()))
        child.on("error", reject)
        child.on("close", (code) => {
          const link = out.trim().split("\n").pop()?.trim() ?? ""
          if (code === 0 && link.startsWith(prefix)) resolve(link)
          else
            reject(
              new Error(
                `No mail with a link ${prefix}… to ${address} (exit ${code}).`,
              ),
            )
        })
      }),
  }
}

/**
 * The start of the link of the SES verification mail. The link has no path
 * (`/?Context=…`), and the inbox needs a prefix with a part after the host,
 * so the prefix holds the start of the query.
 */
export const sesLinkPrefix = (region: string) =>
  `https://email-verification.${region}.amazonaws.com/?Context=`

/** Makes `address` a verified SES identity: SES mails a link, the run opens it. */
export async function verifyAddress(
  ses: SESv2Client,
  inbox: Inbox,
  address: string,
  region: string,
): Promise<void> {
  await ses.send(new CreateEmailIdentityCommand({ EmailIdentity: address }))
  const link = await inbox.waitForLink(address, sesLinkPrefix(region), 300)
  const response = await fetch(link, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok)
    throw new Error(`The SES verification link gave HTTP ${response.status}.`)
  for (let attempt = 0; attempt < 30; attempt++) {
    const identity = await ses.send(
      new GetEmailIdentityCommand({ EmailIdentity: address }),
    )
    if (identity.VerifiedForSendingStatus) return
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
  throw new Error(`SES did not verify ${address} after the link was opened.`)
}

/** Deletes the SES identity of a test address; a missing identity is no error. */
export async function deleteAddress(
  ses: SESv2Client,
  address: string,
): Promise<void> {
  try {
    await ses.send(new DeleteEmailIdentityCommand({ EmailIdentity: address }))
  } catch (error) {
    if (errorName(error) !== "NotFoundException") throw error
  }
}
