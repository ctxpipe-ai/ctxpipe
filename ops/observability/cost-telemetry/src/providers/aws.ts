import {
  CostExplorerClient,
  GetCostAndUsageCommand,
  type Expression,
  type GroupDefinition,
  type ResultByTime,
} from "@aws-sdk/client-cost-explorer"
import { fromTemporaryCredentials } from "@aws-sdk/credential-providers"

import { fetchHandler, ProviderError } from "../http"
import { sumRows, type CostRow, type CreditDay } from "../rows"

/** The name of each account of the organization (billing.account). An account that is not here keeps its id as its name. Each account here gets a tax of 0 when it has none (`withZeroTax`). */
const ACCOUNT_NAMES: Record<string, string> = {
  "213102790567": "production",
  "134416647419": "factory",
  "787752212265": "selfhost-sandbox",
  "115673809568": "archive",
  "573018602187": "preview",
  "007664619564": "management",
}

/**
 * AWS Cost Explorer of the management account: the payer view of every account of the organization.
 *
 * Assumptions (official GetCostAndUsage:
 * https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_GetCostAndUsage.html):
 * - TimePeriod start is inclusive, end is exclusive. The shared 3-day window becomes
 *   Start=first day, End=day after last day.
 * - The rows are the cost before credits: they do not include records of RECORD_TYPE Credit. `credits` reads
 *   those records.
 * - GroupBy takes at most two keys, so the run makes two queries with a RECORD_TYPE filter:
 *   1. RECORD_TYPE = Usage, grouped by LINKED_ACCOUNT and SERVICE: sku is the service, scope is
 *      `{account}/{service}`.
 *   2. RECORD_TYPE is not Usage and not Credit (Tax, Support, Refund, Fee, and each other type), grouped by
 *      LINKED_ACCOUNT and RECORD_TYPE: sku is the record type, scope is `{account}/{record type}`.
 *   On the days of both queries, the rows sum to the bill before credits.
 *   The second query reads the month of the last day and the month before it, not the shared window: Cost Explorer
 *   puts the tax of a month on its first day, and changes it until AWS closes the month.
 * - billing.account is the account's name from ACCOUNT_NAMES.
 * - NetUnblendedCost is a documented metric (cost after discounts). UnblendedCost is
 *   requested too so a group that omits NetUnblendedCost still has a cost figure.
 * - source is always `reported`. Cost Explorer sets Estimated=true for the current
 *   month until the bill finalizes; that is still the provider figure.
 * - Amounts keep their sign: a refund is negative.
 * - A group with no finite cost (neither metric) throws.
 * - usage is 0 and unit is empty: a service sums usage types of different units (hours,
 *   GB-months, requests), so its UsageQuantity is no quantity. UsageQuantity is not requested.
 * - Auth: the SDK default credential chain (the ECS task role) assumes ctxpipe-cost-explorer-read
 *   (a read-only ce:GetCostAndUsage role in the management account) through STS. The STS client
 *   takes the region and the HTTP handler of the Cost Explorer client. This package does not
 *   create credentials or IAM.
 * - Cost Explorer API: $0.01 per paginated request (AWS Cost Explorer pricing). The run calls it only when `due`.
 * - HTTP uses fetchHandler (src/http.ts), so Bun and MSW see the call. maxAttempts
 *   is 1 so retries do not multiply the $0.01-per-page charge.
 */
export async function rows(days: string[]): Promise<CostRow[]> {
  const first = days[0]
  const last = days[days.length - 1]
  if (!first || !last) return []
  const window: Window = { start: first, end: exclusiveEnd(last) }
  const client = costExplorer()
  try {
    const usage = await groupedResults(client, window, "SERVICE", {
      Dimensions: { Key: "RECORD_TYPE", Values: ["Usage"] },
    })
    const start = monthBefore(last)
    const others = await groupedResults(
      client,
      { start, end: window.end },
      "RECORD_TYPE",
      {
        Not: {
          Dimensions: { Key: "RECORD_TYPE", Values: ["Usage", "Credit"] },
        },
      },
    )
    const monthStarts = [start, `${last.slice(0, 7)}-01`]
    if (!monthStarts.every((day) => others.some((one) => one.day === day)))
      throw new ProviderError(
        "parse",
        "Cost Explorer did not return the first day of a month, which has its tax",
      )
    return withZeroTax(
      [...rowsOf(usage), ...sumRows(rowsOf(others))],
      monthStarts,
    )
  } finally {
    client.destroy()
  }
}

/**
 * What credits paid on each day: the records of RECORD_TYPE Credit of all accounts, which `rows` leaves out. The days
 * are the month of the last day and the month before it, not the shared window: until AWS closes a month, it can
 * still change what credits paid on each of its days. Cost Explorer returns each day, one without credits with
 * the total 0, so a credit that AWS takes back replaces the value that an earlier run sent. A day that it does not
 * return is a wrong answer and fails the entry: a 0 would say that nothing was credited.
 *
 * Cost Explorer reports a credit as a negative cost. Here `usd` has the opposite sign, so the cost of a day less its
 * credits is what remains to pay.
 */
export async function credits(days: string[]): Promise<CreditDay[]> {
  const last = days[days.length - 1]
  if (!last) return []
  const start = monthBefore(last)
  const end = exclusiveEnd(last)
  const client = costExplorer()
  try {
    const results = await dailyResults(
      client,
      { start, end },
      { Dimensions: { Key: "RECORD_TYPE", Values: ["Credit"] } },
    )
    const byDay = new Map<string, number>()
    for (const { day, result } of results) {
      const cost = netCost(result.Total)
      if (cost === undefined)
        throw new ProviderError(
          "parse",
          "Cost Explorer credit result had no total",
        )
      byDay.set(day, 0 - cost)
    }
    return daysBetween(start, end).map((day) => {
      const usd = byDay.get(day)
      if (usd === undefined)
        throw new ProviderError(
          "parse",
          "Cost Explorer did not return each day of the credits",
        )
      return { day, usd }
    })
  } finally {
    client.destroy()
  }
}

/** Each day from `start` until the day before `end`. */
function daysBetween(start: string, end: string): string[] {
  const days: string[] = []
  for (let day = start; day < end; day = exclusiveEnd(day)) days.push(day)
  return days
}

/** The first day of the month before the month of `day`. */
function monthBefore(day: string): string {
  const [year = 0, month = 0] = day.split("-").map(Number)
  return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 10)
}

function costExplorer(): CostExplorerClient {
  return new CostExplorerClient({
    region: "us-east-1",
    // A constant, not an env var: the factory policy pack forbids another account's ARN in the task definition.
    credentials: fromTemporaryCredentials({
      params: {
        RoleArn: "arn:aws:iam::007664619564:role/ctxpipe-cost-explorer-read",
        RoleSessionName: "ctxpipe-cost-telemetry",
      },
    }),
    requestHandler: fetchHandler(),
    maxAttempts: 1,
  })
}

/** From the day `start` until the day before `end`. */
type Window = { start: string; end: string }

/** The account of the tax of all accounts that are not in ACCOUNT_NAMES. */
const UNMAPPED = "unmapped"

/**
 * The rows, and a tax of 0 for each account of ACCOUNT_NAMES and for UNMAPPED that has no tax on a day of
 * `monthStarts`. When AWS takes a tax back, Cost Explorer can have no group for it, and the row that an earlier run
 * sent would keep its value. The job does not know which accounts an earlier run had, so the tax of the accounts
 * without a name is one row, which each run can replace.
 */
function withZeroTax(rows: CostRow[], monthStarts: string[]): CostRow[] {
  const sent = new Set(rows.map((row) => `${row.day} ${row.scope}`))
  const zeros = monthStarts.flatMap((day) =>
    [...Object.keys(ACCOUNT_NAMES), UNMAPPED].map((account) =>
      costRow(day, account, "Tax", 0),
    ),
  )
  return [
    ...rows,
    ...zeros.filter((row) => !sent.has(`${row.day} ${row.scope}`)),
  ]
}

function costRow(
  day: string,
  account: string,
  sku: string,
  costUsd: number,
): CostRow {
  return {
    day,
    provider: "aws",
    sku,
    scope: `${account}/${sku}`,
    usage: 0,
    unit: "",
    costUsd,
    source: "reported",
    account: ACCOUNT_NAMES[account] ?? account,
  }
}

/** One daily query, grouped by LINKED_ACCOUNT and `key`. */
function groupedResults(
  client: CostExplorerClient,
  window: Window,
  key: "SERVICE" | "RECORD_TYPE",
  filter: Expression,
): Promise<DayResult[]> {
  return dailyResults(client, window, filter, [
    { Type: "DIMENSION", Key: "LINKED_ACCOUNT" },
    { Type: "DIMENSION", Key: key },
  ])
}

/** One row per group and day, and one for the tax of all UNMAPPED accounts. The sku is the second key of the group. */
function rowsOf(results: DayResult[]): CostRow[] {
  return results.flatMap(({ day, result }) =>
    (result.Groups ?? []).map((group) => {
      const account = group.Keys?.[0]
      const sku = group.Keys?.[1]
      if (!account || !sku)
        throw new ProviderError(
          "parse",
          "Cost Explorer group was missing one of its two keys",
        )
      const costUsd = netCost(group.Metrics)
      if (costUsd === undefined)
        throw new ProviderError(
          "parse",
          `Cost Explorer group ${account}/${sku} on ${day} was missing NetUnblendedCost and UnblendedCost`,
        )
      const own = sku !== "Tax" || account in ACCOUNT_NAMES
      return costRow(day, own ? account : UNMAPPED, sku, costUsd)
    }),
  )
}

type DayResult = { day: string; result: ResultByTime }

/** Far more pages than a query of two months needs. Each page costs $0.01. */
const MAX_PAGES = 50

/** The days of every page of one daily query. A page token that repeats, or too many pages, is an error. */
async function dailyResults(
  client: CostExplorerClient,
  period: Window,
  filter: Expression,
  groupBy?: GroupDefinition[],
): Promise<DayResult[]> {
  const results: DayResult[] = []
  const seen = new Set<string>()
  let nextPageToken: string | undefined
  do {
    const response = await client.send(
      new GetCostAndUsageCommand({
        TimePeriod: { Start: period.start, End: period.end },
        Granularity: "DAILY",
        Filter: filter,
        Metrics: ["NetUnblendedCost", "UnblendedCost"],
        GroupBy: groupBy,
        NextPageToken: nextPageToken,
      }),
    )
    if (!Array.isArray(response.ResultsByTime))
      throw new ProviderError(
        "parse",
        "Cost Explorer response was missing ResultsByTime",
      )
    for (const result of response.ResultsByTime) {
      const day = result.TimePeriod?.Start
      if (!day)
        throw new ProviderError(
          "parse",
          "Cost Explorer result was missing TimePeriod.Start",
        )
      results.push({ day, result })
    }
    nextPageToken = response.NextPageToken
    if (nextPageToken) {
      if (seen.has(nextPageToken) || seen.size + 1 >= MAX_PAGES)
        throw new ProviderError(
          "parse",
          "Cost Explorer repeated a page token or returned too many pages",
        )
      seen.add(nextPageToken)
    }
  } while (nextPageToken)
  return results
}

function exclusiveEnd(lastDay: string): string {
  const startMs = Date.parse(`${lastDay}T00:00:00.000Z`)
  if (!Number.isFinite(startMs)) throw new Error(`invalid day ${lastDay}`)
  return new Date(startMs + 86_400_000).toISOString().slice(0, 10)
}

type Metrics = Record<string, { Amount?: string } | undefined> | undefined

function netCost(metrics: Metrics): number | undefined {
  return (
    metricAmount(metrics, "NetUnblendedCost") ??
    metricAmount(metrics, "UnblendedCost")
  )
}

function metricAmount(metrics: Metrics, name: string): number | undefined {
  const amount = metrics?.[name]?.Amount
  if (typeof amount !== "string" || amount.trim() === "") return undefined
  const value = Number(amount)
  return Number.isFinite(value) ? value : undefined
}

/** Cost Explorer is billed per paginated request and updates at least daily, so the hourly run calls it only at 12:17 UTC. */
export function due(now: Date): boolean {
  return now.getUTCHours() === 12
}
