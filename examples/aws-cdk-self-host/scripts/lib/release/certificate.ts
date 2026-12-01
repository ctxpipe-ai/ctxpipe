import {
  type ACMClient,
  DeleteCertificateCommand,
  DescribeCertificateCommand,
  paginateListCertificates,
  RequestCertificateCommand,
} from "@aws-sdk/client-acm"

import { errorName } from "../aws"
import type { RunRecord } from "./cloudflare-dns"

/*
 * The certificate of a run on a name whose DNS is not in Route 53: a
 * customer with external DNS gives the construct an issued certificate
 * (`customDomain.certificate`). The harness requests it, and its DNS
 * validation record goes to the DNS of the name.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Requests a DNS-validated certificate of `domain`; returns its ARN. */
export async function requestCertificate(
  acm: ACMClient,
  domain: string,
  tag: { key: string; value: string },
): Promise<string> {
  const { CertificateArn } = await acm.send(
    new RequestCertificateCommand({
      DomainName: domain,
      ValidationMethod: "DNS",
      Tags: [{ Key: tag.key, Value: tag.value }],
    }),
  )
  if (!CertificateArn) throw new Error("ACM gave no certificate ARN.")
  return CertificateArn
}

/** The DNS validation record of the certificate; ACM gives it a few seconds after the request. */
export async function validationRecord(
  acm: ACMClient,
  arn: string,
): Promise<RunRecord> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const record = (
      await acm.send(new DescribeCertificateCommand({ CertificateArn: arn }))
    ).Certificate?.DomainValidationOptions?.[0]?.ResourceRecord
    if (record?.Name && record.Value)
      return {
        name: record.Name.replace(/\.$/, "").toLowerCase(),
        type: "CNAME",
        value: record.Value.replace(/\.$/, "").toLowerCase(),
        proxied: false,
      }
    await sleep(2_000)
  }
  throw new Error(`ACM gave no validation record for ${arn}.`)
}

/** Waits until ACM issues the certificate. */
export async function waitForIssued(
  acm: ACMClient,
  arn: string,
  minutes = 30,
): Promise<void> {
  const deadline = Date.now() + minutes * 60_000
  for (;;) {
    const status = (
      await acm.send(new DescribeCertificateCommand({ CertificateArn: arn }))
    ).Certificate?.Status
    if (status === "ISSUED") return
    if (status !== "PENDING_VALIDATION")
      throw new Error(`The certificate is ${status}.`)
    if (Date.now() > deadline)
      throw new Error(`ACM did not issue the certificate in ${minutes} min.`)
    console.log("Waiting: ACM validates the certificate…")
    await sleep(15_000)
  }
}

/**
 * Deletes the certificate. The load balancer of a stack that was just
 * deleted can hold it for a few minutes (`ResourceInUseException`).
 */
export async function deleteCertificate(
  acm: ACMClient,
  arn: string,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await acm.send(new DeleteCertificateCommand({ CertificateArn: arn }))
      return
    } catch (error) {
      if (errorName(error) === "ResourceNotFoundException") return
      if (errorName(error) !== "ResourceInUseException" || attempt >= 20)
        throw error
      await sleep(30_000)
    }
  }
}

/** The ARNs of each certificate of `domain` in the account and Region. */
export async function certificatesOf(
  acm: ACMClient,
  domain: string,
): Promise<string[]> {
  const out: string[] = []
  for await (const page of paginateListCertificates(
    { client: acm },
    // Without statuses, ACM lists only some of them.
    {
      CertificateStatuses: [
        "PENDING_VALIDATION",
        "ISSUED",
        "INACTIVE",
        "EXPIRED",
        "VALIDATION_TIMED_OUT",
        "REVOKED",
        "FAILED",
      ],
    },
  ))
    for (const summary of page.CertificateSummaryList ?? [])
      if (summary.DomainName === domain && summary.CertificateArn)
        out.push(summary.CertificateArn)
  return out
}
