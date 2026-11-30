// The SES checks: `ses.identity` and `ses.sandbox`.

import {
  GetAccountCommand,
  GetEmailIdentityCommand,
  SESv2Client,
} from "@aws-sdk/client-sesv2"

import type { CheckResult } from "../../result.js"
import { type DoctorContext, errorName, stackOwns } from "../context.js"

/** No SES identity of the sender domain is there that another stack owns. */
export async function checkSesIdentity(
  context: DoctorContext,
  senderDomain: string,
): Promise<CheckResult> {
  try {
    await new SESv2Client(context.aws()).send(
      new GetEmailIdentityCommand({ EmailIdentity: senderDomain }),
    )
  } catch (error) {
    if (errorName(error) !== "NotFoundException") throw error
    return {
      id: "ses.identity",
      status: "pass",
      detail: `No SES identity of ${senderDomain} yet: the stack makes it.`,
    }
  }
  if (await stackOwns(context, "AWS::SES::EmailIdentity", senderDomain))
    return {
      id: "ses.identity",
      status: "pass",
      detail: `The SES identity of ${senderDomain} is of the stack ${context.settings.stackName}.`,
    }
  return {
    id: "ses.identity",
    status: "fail",
    detail: `An SES identity of ${senderDomain} is there already, and the stack ${context.settings.stackName} does not own it, so the stack cannot make it.`,
    fix: {
      say: `ctxpipe sends its mail from ${senderDomain}, and an SES identity of that domain is in this account and region already (another stack, or one made by hand). Remove that identity, or put ctxpipe in a hosted zone of another domain.`,
    },
  }
}

/** `sesv2:GetAccount`: production access, else the sandbox. */
export async function checkSesSandbox(
  context: DoctorContext,
  senderDomain: string | undefined,
): Promise<CheckResult> {
  const { region } = context.settings
  const account = await new SESv2Client(context.aws()).send(
    new GetAccountCommand({}),
  )
  if (account.SendingEnabled === false)
    return {
      id: "ses.sandbox",
      status: "needs_person",
      detail: `SES sending is paused for this account in ${region}.`,
      fix: {
        url: `https://${region}.console.aws.amazon.com/ses/home?region=${region}#/account`,
        say: "AWS paused the SES mail of this account. Open the SES account page, and ask AWS to turn sending on again.",
        wait: "about 24 hours",
      },
    }
  if (account.ProductionAccessEnabled)
    return {
      id: "ses.sandbox",
      status: "pass",
      detail: `SES has production access in ${region}.`,
    }
  const admin = context.settings.adminEmail ?? "the admin address"
  // The stack verifies its sender domain with DKIM, so SES sends to an
  // address of that domain with no verification link.
  const inSenderDomain =
    !!senderDomain &&
    !!context.settings.adminEmail?.toLowerCase().endsWith(`@${senderDomain}`)
  return {
    id: "ses.sandbox",
    status: "warn",
    detail: `SES is in the sandbox in ${region}: it sends only to verified addresses.`,
    fix: {
      url: `https://${region}.console.aws.amazon.com/ses/home?region=${region}#/account`,
      say: `${
        inSenderDomain
          ? `SES sends mail only to verified addresses. ${admin} is in the domain that the stack verifies, so you can sign up as the first user with no extra step.`
          : `SES sends mail only to verified addresses. \`ctxpipe aws deploy\` makes ${admin} an SES identity: click the link in the mail from AWS, and you can sign up as the first user.`
      } Teammates get mail only after you ask for SES production access on the SES account page.`,
      wait: "link: minutes; production access: about 24 hours",
      // Deploy makes the admin address an identity only outside the sender
      // domain.
      byDeploy: !inSenderDomain,
    },
  }
}
