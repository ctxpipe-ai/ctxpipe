// The DNS checks: `dns.zone`, `dns.delegation`, `dns.record` and
// `dns.certificate`. With no Route 53 zone of the account that holds the
// domain, the DNS is external (ADR-076 decision 7.2).

import {
  ACMClient,
  type CertificateDetail,
  DescribeCertificateCommand,
  paginateListCertificates,
} from "@aws-sdk/client-acm"
import {
  GetHostedZoneCommand,
  ListResourceRecordSetsCommand,
  paginateListHostedZones,
  Route53Client,
} from "@aws-sdk/client-route-53"

import type { CheckResult } from "../../result.js"
import {
  type AwsConfig,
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
  const { app } = context.settings
  const configuredId = app?.config.hostedZoneId
  if (app && !configuredId)
    return {
      result: {
        id: "dns.zone",
        status: "skip",
        detail: `External DNS: ctxpipe.aws.json has no Route 53 hosted zone, so the DNS admin adds the records of ${domain}.`,
      },
    }
  if (!configuredId) {
    const { check, found } = await findHostedZone(domain, context.aws())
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

/** The public hosted zone whose name is the longest suffix of the domain. */
export async function findHostedZone(
  domain: string,
  aws: AwsConfig,
): Promise<{ check: CheckResult; found?: Zone }> {
  // Route 53 is a global service; its API is in us-east-1.
  const client = new Route53Client({ ...aws, region: "us-east-1" })
  const zones: Zone[] = []
  for await (const page of paginateListHostedZones({ client }, {}))
    for (const zone of page.HostedZones ?? [])
      if (!zone.Config?.PrivateZone && zone.Id && zone.Name)
        zones.push({
          id: zone.Id.replace(/^\/hostedzone\//, ""),
          name: normalizeName(zone.Name) ?? "",
        })
  const matches = zones
    .filter((z) => domain === z.name || domain.endsWith(`.${z.name}`))
    .sort((a, b) => b.name.length - a.name.length)
  const best = matches[0]
  if (!best)
    return {
      check: {
        id: "dns.zone",
        status: "skip",
        detail: `External DNS: no public Route 53 hosted zone of this account holds ${domain}, so the DNS admin adds its records.`,
      },
    }
  const twins = matches.filter((z) => z.name === best.name)
  if (twins.length > 1)
    return {
      check: {
        id: "dns.zone",
        status: "fail",
        detail: `More than one public hosted zone has the name ${best.name}: ${twins.map((z) => z.id).join(", ")}`,
        fix: {
          say: `Delete the public hosted zone ${best.name} that the registrar does not delegate to, then run init again.`,
        },
      },
    }
  return {
    check: {
      id: "dns.zone",
      status: "pass",
      detail: `The public hosted zone ${best.name} (${best.id}) holds ${domain}`,
    },
    found: best,
  }
}

/** True when a name of a certificate covers the domain: the same name, or a wildcard of its parent. */
function covers(names: string[], domain: string): boolean {
  const parent = domain.slice(domain.indexOf(".") + 1)
  return names
    .map((name) => normalizeName(name))
    .some((name) => name === domain || name === `*.${parent}`)
}

/**
 * The ACM certificate of the region that covers the domain: an issued one
 * first, else one that waits for its validation record.
 */
export async function findCertificate(
  aws: AwsConfig,
  domain: string,
): Promise<{ arn: string; status: string } | undefined> {
  const client = new ACMClient(aws)
  const found: { arn: string; status: string }[] = []
  for await (const page of paginateListCertificates(
    { client },
    {
      CertificateStatuses: ["ISSUED", "PENDING_VALIDATION"],
      // ACM lists only RSA_1024 and RSA_2048 keys by default. Add the ECDSA
      // keys that ACM issues; a load balancer takes each of these types.
      Includes: {
        keyTypes: ["RSA_1024", "RSA_2048", "EC_prime256v1", "EC_secp384r1"],
      },
    },
  ))
    for (const summary of page.CertificateSummaryList ?? []) {
      if (!summary.CertificateArn || !summary.Status) continue
      let names = [
        summary.DomainName ?? "",
        ...(summary.SubjectAlternativeNameSummaries ?? []),
      ]
      if (summary.HasAdditionalSubjectAlternativeNames) {
        const { Certificate } = await client.send(
          new DescribeCertificateCommand({
            CertificateArn: summary.CertificateArn,
          }),
        )
        names = Certificate?.SubjectAlternativeNames ?? names
      }
      if (covers(names, domain))
        found.push({ arn: summary.CertificateArn, status: summary.Status })
    }
  return found.find((c) => c.status === "ISSUED") ?? found[0]
}

/** The validation record of a certificate, or undefined while ACM makes it. */
function validationRecord(certificate: CertificateDetail): string | undefined {
  const records = (certificate.DomainValidationOptions ?? []).flatMap(
    (option) => (option.ResourceRecord ? [option.ResourceRecord] : []),
  )
  if (records.length === 0) return undefined
  return records
    .map((record) => `${record.Type} ${record.Name} → ${record.Value}`)
    .join("; ")
}

/** `dns.certificate` when no ACM certificate of the region covers the domain: `aws deploy` requests one. */
export function noCertificate(domain: string, region: string): CheckResult {
  return {
    id: "dns.certificate",
    status: "warn",
    detail: `No ACM certificate of ${region} covers ${domain}.`,
    fix: {
      byDeploy: true,
      say: `ctxpipe aws deploy requests the certificate for ${domain}. Then the DNS admin adds its validation record.`,
    },
  }
}

/**
 * External DNS, or a certificate in ctxpipe.aws.json: an ACM certificate of
 * the region covers the domain and is issued. With a Route 53 zone and no
 * certificate in ctxpipe.aws.json, the stack makes the certificate itself.
 */
export async function checkCertificate(
  context: DoctorContext,
  domain: string,
): Promise<CheckResult> {
  const id = "dns.certificate"
  const { app } = context.settings
  const arn = app?.config.certificateArn
  if (!arn) {
    const found = await findCertificate(context.aws(), domain)
    if (!found) return noCertificate(domain, context.settings.region)
    const certificate = await describeCertificate(context, found.arn)
    if (found.status === "PENDING_VALIDATION")
      return pending(id, domain, found.arn, certificate)
    return app
      ? {
          id,
          status: "warn",
          detail: `The issued certificate ${found.arn} covers ${domain}; ctxpipe.aws.json does not name it yet.`,
          fix: {
            byDeploy: true,
            say: `ctxpipe aws deploy writes the certificate ${found.arn} into ctxpipe.aws.json.`,
          },
        }
      : {
          id,
          status: "pass",
          detail: `The issued certificate ${found.arn} covers ${domain}; ctxpipe aws init writes it into ctxpipe.aws.json.`,
        }
  }
  const certificate = await describeCertificate(context, arn)
  const names = [
    certificate.DomainName ?? "",
    ...(certificate.SubjectAlternativeNames ?? []),
  ]
  const remove = `Remove "certificateArn" from ctxpipe.aws.json, then run \`ctxpipe aws deploy --yes\` again: it requests a new certificate.`
  if (!covers(names, domain))
    return {
      id,
      status: "fail",
      detail: `The certificate ${arn} of ctxpipe.aws.json does not cover ${domain} (it covers ${names.filter(Boolean).join(", ")}).`,
      fix: { say: remove },
    }
  if (certificate.Status === "ISSUED")
    return {
      id,
      status: "pass",
      detail: `The certificate ${arn} covers ${domain} and is issued.`,
    }
  if (certificate.Status === "PENDING_VALIDATION")
    return pending(id, domain, arn, certificate)
  return {
    id,
    status: "fail",
    detail: `The certificate ${arn} of ctxpipe.aws.json is ${certificate.Status}.`,
    fix: { say: remove },
  }
}

async function describeCertificate(
  context: DoctorContext,
  arn: string,
): Promise<CertificateDetail> {
  const { Certificate } = await new ACMClient(context.aws()).send(
    new DescribeCertificateCommand({ CertificateArn: arn }),
  )
  if (!Certificate) throw new Error(`ACM gave no certificate ${arn}`)
  return Certificate
}

function pending(
  id: string,
  domain: string,
  arn: string,
  certificate: CertificateDetail,
): CheckResult {
  const record = validationRecord(certificate)
  return {
    id,
    status: "needs_person",
    detail: `The certificate ${arn} of ${domain} waits for its validation record.`,
    fix: {
      say: record
        ? `Ask your DNS admin to add this record (DNS only, not proxied), then tell me when it is there: ${record}. AWS issues the certificate some minutes later.`
        : "AWS makes the validation record of the certificate in a minute. Run ctxpipe aws doctor again to get it.",
      wait: "minutes after the record is in DNS",
    },
  }
}

/** A record of the stack output `DnsRecords`, for the DNS admin (ADR-076 decision 7.1). */
export interface DnsRecord {
  name: string
  type: string
  value: string
}

/** The records of the value of the output `DnsRecords`; [] for a value that is not a list of records. */
export function parseDnsRecords(value: string | undefined): DnsRecord[] {
  let records: unknown
  try {
    records = JSON.parse(value ?? "[]")
  } catch {
    return []
  }
  if (!Array.isArray(records)) return []
  return (records as Partial<DnsRecord>[]).filter(
    (r): r is DnsRecord => !!(r?.name && r.type && r.value),
  )
}

/** The records as lines for a person: `CNAME <name> → <value>`. */
export function recordLines(records: DnsRecord[]): string {
  return records.map((r) => `${r.type} ${r.name} → ${r.value}`).join("; ")
}
