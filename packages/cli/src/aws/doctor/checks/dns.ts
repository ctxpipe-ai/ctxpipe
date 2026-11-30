// The DNS checks: `dns.zone`, `dns.delegation` and `dns.record`.

import {
  GetHostedZoneCommand,
  ListResourceRecordSetsCommand,
  Route53Client,
} from "@aws-sdk/client-route-53"

import { findHostedZone } from "../../init.js"
import type { CheckResult } from "../../result.js"
import {
  type DoctorContext,
  errorName,
  stackOwns,
  type Zone,
} from "../context.js"
import { normalizeName } from "../settings.js"

/** Route 53 is global; its API is in us-east-1. */
const route53 = (context: DoctorContext) =>
  new Route53Client(context.aws("us-east-1"))

/** The zone of an id, or undefined when the account has no zone with the id. */
async function zoneOf(
  context: DoctorContext,
  id: string,
): Promise<(Zone & { private: boolean }) | undefined> {
  try {
    const { HostedZone: zone } = await route53(context).send(
      new GetHostedZoneCommand({ Id: id }),
    )
    return {
      id,
      name: normalizeName(zone?.Name) ?? "",
      private: !!zone?.Config?.PrivateZone,
    }
  } catch (error) {
    if (errorName(error) === "NoSuchHostedZone") return undefined
    throw error
  }
}

/**
 * After `init`, the zone of `ctxpipe.aws.json`, because the stack writes its
 * records there. Before `init`, the zone search of `init`: the public zone
 * with the longest name that holds the domain.
 */
export async function checkZone(
  context: DoctorContext,
  domain: string,
): Promise<{ result: CheckResult; zone?: Zone }> {
  const configuredId = context.settings.app?.config.hostedZoneId
  if (!configuredId) {
    const { check, found } = await findHostedZone(
      domain,
      context.settings.profile,
    )
    return { result: check, zone: found }
  }
  const zone = await zoneOf(context, configuredId)
  const fail = (detail: string, say: string) => ({
    result: { id: "dns.zone", status: "fail" as const, detail, fix: { say } },
  })
  if (!zone)
    return {
      result: {
        id: "dns.zone",
        status: "needs_person",
        detail: `This account has no hosted zone ${configuredId}, the zone of ctxpipe.aws.json.`,
        fix: {
          say: "The hosted zone in ctxpipe.aws.json is not in this AWS account. Use the profile of the account that holds it, or run `ctxpipe aws init` again.",
          wait: "minutes",
        },
      },
    }
  if (zone.private)
    return fail(
      `The hosted zone ${zone.name} (${zone.id}) of ctxpipe.aws.json is private.`,
      "ctxpipe needs a public hosted zone. Run `ctxpipe aws init` again with a domain under a public zone.",
    )
  if (domain !== zone.name && !domain.endsWith(`.${zone.name}`))
    return fail(
      `The hosted zone ${zone.name} (${zone.id}) of ctxpipe.aws.json does not hold ${domain}.`,
      "The domain and the hosted zone in ctxpipe.aws.json do not match. Run `ctxpipe aws init` again.",
    )
  return {
    result: {
      id: "dns.zone",
      status: "pass",
      detail: `The public hosted zone ${zone.name} (${zone.id}) holds ${domain}.`,
    },
    zone: { id: zone.id, name: zone.name },
  }
}

/** The NS records of `name` in public DNS (DNS over HTTPS). */
async function publicNameServers(name: string): Promise<string[]> {
  const url = new URL("https://cloudflare-dns.com/dns-query")
  url.searchParams.set("name", name)
  url.searchParams.set("type", "NS")
  const response = await fetch(url, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok)
    throw new Error(`Public DNS answered ${response.status} for ${name}.`)
  const body = (await response.json()) as {
    Answer?: { type: number; data: string }[]
  }
  return (body.Answer ?? [])
    .filter((answer) => answer.type === 2)
    .map((answer) => normalizeName(answer.data) ?? "")
}

/** The public NS records of the zone name are the name servers of the zone. */
export async function checkDelegation(
  context: DoctorContext,
  zone: Zone,
): Promise<CheckResult> {
  const hosted = await route53(context).send(
    new GetHostedZoneCommand({ Id: zone.id }),
  )
  const expected = (hosted.DelegationSet?.NameServers ?? []).map(
    (server) => normalizeName(server) ?? "",
  )
  const found = await publicNameServers(zone.name)
  const delegated =
    found.length === expected.length &&
    found.every((server) => expected.includes(server))
  if (delegated)
    return {
      id: "dns.delegation",
      status: "pass",
      detail: `Public DNS delegates ${zone.name} to the name servers of the zone.`,
    }
  return {
    id: "dns.delegation",
    status: "needs_person",
    detail:
      found.length === 0
        ? `Public DNS has no NS records for ${zone.name}.`
        : `Public DNS gives other NS records for ${zone.name}: ${found.join(", ")}.`,
    fix: {
      say: `At the registrar of your domain (or in the parent zone), set the NS records of ${zone.name} to exactly: ${expected.join(", ")}. AWS cannot issue the TLS certificate before that.`,
      wait: "minutes to 48 hours (DNS)",
    },
  }
}

/** No record is at the domain yet, or only the records of this stack. */
export async function checkRecord(
  context: DoctorContext,
  zone: Zone,
  domain: string,
): Promise<CheckResult> {
  const page = await route53(context).send(
    new ListResourceRecordSetsCommand({
      HostedZoneId: zone.id,
      StartRecordName: domain,
      MaxItems: 20,
    }),
  )
  const records = (page.ResourceRecordSets ?? []).filter(
    (record) =>
      normalizeName(record.Name) === domain &&
      // The apex of a zone always has its NS and SOA records.
      !(domain === zone.name && ["NS", "SOA"].includes(record.Type ?? "")),
  )
  if (records.length === 0)
    return {
      id: "dns.record",
      status: "pass",
      detail: `No record is at ${domain} yet.`,
    }
  if (await stackOwns(context, "AWS::Route53::RecordSet", domain))
    return {
      id: "dns.record",
      status: "pass",
      detail: `The records at ${domain} are of the stack ${context.settings.stackName}.`,
    }
  return {
    id: "dns.record",
    status: "fail",
    detail: `${domain} has records already (${records.map((record) => record.Type).join(", ")}) that the stack ${context.settings.stackName} does not own.`,
    fix: {
      say: `The domain ${domain} is in use already. Choose another domain name for ctxpipe, or remove the records at ${domain}.`,
    },
  }
}
