// `quotas.compute`: the Service Quotas of the size, limit minus use.

import {
  CloudWatchClient,
  GetMetricStatisticsCommand,
} from "@aws-sdk/client-cloudwatch"
import {
  GetAWSDefaultServiceQuotaCommand,
  GetServiceQuotaCommand,
  type ServiceQuota,
  ServiceQuotasClient,
} from "@aws-sdk/client-service-quotas"

import type { CheckResult } from "../../result.js"
import { awsCommand, type DoctorContext, errorName } from "../context.js"
import type { DeploymentNeeds } from "../needs.js"

type QuotaNeed = DeploymentNeeds["quotas"][number]

/** The applied value of the quota, else its AWS default. */
async function quotaOf(
  client: ServiceQuotasClient,
  need: QuotaNeed,
): Promise<ServiceQuota | undefined> {
  const key = { ServiceCode: need.serviceCode, QuotaCode: need.quotaCode }
  try {
    return (await client.send(new GetServiceQuotaCommand(key))).Quota
  } catch (error) {
    if (errorName(error) !== "NoSuchResourceException") throw error
    return (await client.send(new GetAWSDefaultServiceQuotaCommand(key))).Quota
  }
}

/**
 * The use of the quota: the peak of its usage metric in the last hour, or
 * undefined when the quota has no usage metric.
 */
async function useOf(
  cloudWatch: CloudWatchClient,
  quota: ServiceQuota | undefined,
): Promise<number | undefined> {
  const metric = quota?.UsageMetric
  if (!metric?.MetricNamespace || !metric.MetricName) return undefined
  const now = Date.now()
  const stats = await cloudWatch.send(
    new GetMetricStatisticsCommand({
      Namespace: metric.MetricNamespace,
      MetricName: metric.MetricName,
      Dimensions: Object.entries(metric.MetricDimensions ?? {}).map(
        ([Name, Value]) => ({ Name, Value }),
      ),
      StartTime: new Date(now - 60 * 60_000),
      EndTime: new Date(now),
      Period: 300,
      Statistics: ["Maximum"],
    }),
  )
  return Math.max(
    0,
    ...(stats.Datapoints ?? []).map((point) => point.Maximum ?? 0),
  )
}

export async function checkComputeQuotas(
  context: DoctorContext,
  needs: DeploymentNeeds,
): Promise<CheckResult> {
  const { region } = context.settings
  const client = new ServiceQuotasClient(context.aws())
  const cloudWatch = new CloudWatchClient(context.aws())
  const rows = await Promise.all(
    needs.quotas.map(async (need) => {
      const quota = await quotaOf(client, need)
      const limit = quota?.Value ?? 0
      const use = await useOf(cloudWatch, quota)
      return { need, limit, use, free: limit - (use ?? 0) }
    }),
  )
  const detail = rows
    .map(
      ({ need, limit, use }) =>
        `${need.name}: need ${need.need}, limit ${limit}, in use ${use ?? "not known"}`,
    )
    .join("; ")
  const short = rows.filter(({ need, free }) => free < need.need)
  if (short.length === 0) {
    // With no usage metric, resources that are there already can use the
    // quota up; doctor cannot see them.
    const unknown = rows.filter(({ use }) => use === undefined)
    if (unknown.length > 0)
      return {
        id: "quotas.compute",
        status: "warn",
        detail: `${detail}. The use of ${unknown.map(({ need }) => need.name).join(", ")} is not known: check it in Service Quotas.`,
      }
    return { id: "quotas.compute", status: "pass", detail: `${detail}.` }
  }
  const requests = short.map(({ need, use }) => ({
    need,
    value: Math.ceil((use ?? 0) + need.need),
  }))
  return {
    id: "quotas.compute",
    status: "needs_person",
    detail: `${detail}.`,
    fix: {
      command: requests
        .map(({ need, value }) =>
          awsCommand(
            context.settings,
            "service-quotas",
            "request-service-quota-increase",
            "--service-code",
            need.serviceCode,
            "--quota-code",
            need.quotaCode,
            "--desired-value",
            String(value),
          ),
        )
        .join(" && "),
      url: `https://${region}.console.aws.amazon.com/servicequotas/home`,
      say: `The AWS account has too little quota for this size of ctxpipe. Ask AWS for more: ${requests.map(({ need, value }) => `${need.name} (${need.serviceCode} ${need.quotaCode}) to ${value}`).join("; ")}.`,
      wait: "hours to days",
    },
  }
}
