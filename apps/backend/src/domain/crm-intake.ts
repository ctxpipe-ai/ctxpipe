import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  min,
  notExists,
  or,
  type SQLWrapper,
  sql,
} from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"

import { deploymentEnvironment } from "../../../../shared/deployment-environment.js"
import { parseEnv } from "../config/env.js"
import { getSystemDb, tryGetOrgDb, withOrgDbContext } from "../db/client.js"
import { userClassifications } from "../db/schema/account_classifications.js"
import {
  members,
  oauthAccessTokens,
  oauthConsents,
  oauthRefreshTokens,
  organizations,
  users,
} from "../db/schema/auth.js"
import { connections } from "../db/schema/connections.js"
import {
  CRM_MILESTONES,
  type CrmIntakePayload,
  type CrmIntakeSource,
  type CrmMilestone,
  crmIntakeOutbox,
  isCrmMilestone,
} from "../db/schema/crm_intake_outbox.js"
import { earlyAccessInviteRedemptions } from "../db/schema/early_access_invite_redemptions.js"
import { repositories } from "../db/schema/repositories.js"
import { generateObjectId } from "../lib/id.js"
import { storedConnectionStatus } from "../models/connection-status.js"
import { sqlState } from "../observability/dbTrace.js"
import { log } from "../observability/logger.js"
import { effectiveUserClassificationSql } from "./account-classification.js"
import { accountGroupSql } from "./account-links.js"

/*
 * Each sign-up becomes a person in the CRM of the ctxpipe team (CTX-1630),
 * and so does each sign-up that the early-access gate refuses (CTX-1989,
 * `src/auth/early-access.ts`), as `app-waitlist`. Each milestone of a user
 * (CTX-1991) goes to the events endpoint of the intake, once, after the
 * sign-up of that user.
 * The Better Auth hook writes a row to `crm_intake_outbox` and makes no
 * network call, so the CRM cannot slow down or fail a sign-up. The worker
 * sends the due rows to the CRM intake with a Cloudflare Access service token
 * and tries again with backoff until the intake accepts the row. Only hosted
 * production records and sends: a preview runs on a copy of the production
 * data, so a preview must never post, even when it has the variables.
 */

type Env = Record<string, string | undefined>

type CrmIntakeTarget = { url: string; clientId: string; clientSecret: string }

/** The minutes from the sign-up to the first send, so that the onboarding usually has made the organization. */
const FIRST_SEND_DELAY_MS = 5 * 60_000
/** A claimed row is not claimed again for this time, while its send runs. */
const CLAIM_LEASE_MS = 2 * 60_000
/** The retry of a classification or an account group: missing CRM fields and duplicate links may need an operator to resolve. */
const CRM_STATE_RETRY_MS = 60 * 60_000
const STALE_AFTER_MS = 24 * 60 * 60_000

/** The intake refuses a larger body. */
const MAX_BODY_BYTES = 16 * 1024

/** The first 200 characters (code points) of a name, or undefined when it is empty. */
function shortName(value: string): string | undefined {
  return Array.from(value.trim()).slice(0, 200).join("") || undefined
}

/** The stable message of the alert on sign-ups that the CRM did not get in 24 hours. */
export const STALE_ALERT_MESSAGE =
  "CRM intake: sign-ups not sent for more than 24 hours"
/** The stable message of the alert on a sign-up that the intake refused. */
export const REFUSED_ALERT_MESSAGE = "CRM intake: the intake refused a sign-up"

/** True when this deployment records sign-ups: hosted production with `CRM_INTAKE_URL`. */
export function crmIntakeRecords(env: Env): boolean {
  return (
    deploymentEnvironment(env) === "production" &&
    parseEnv(env).CRM_INTAKE_URL !== undefined
  )
}

/** Where the worker sends, or undefined when this deployment must not send. */
function crmIntakeTarget(env: Env): CrmIntakeTarget | undefined {
  if (deploymentEnvironment(env) !== "production") return undefined
  const {
    CRM_INTAKE_URL: url,
    CRM_INTAKE_ACCESS_CLIENT_ID: clientId,
    CRM_INTAKE_ACCESS_CLIENT_SECRET: clientSecret,
  } = parseEnv(env)
  return url && clientId && clientSecret
    ? { url, clientId, clientSecret }
    : undefined
}

/**
 * Better Auth `databaseHooks.user.create.after`. Better Auth runs it after the
 * database work of the sign-up, in the same request. The Drizzle adapter here
 * has no transactions, so the row cannot be in the transaction of the user.
 * A failure does not fail the sign-up: the log names the SQLSTATE only, never
 * the user, and the sign-up does not get to the CRM. The row names the CRM
 * invite that made the account, when one did.
 */
export async function recordSignupForCrm(user: {
  id: string
  email: string
  name: string
  createdAt: Date
}): Promise<void> {
  const name = shortName(user.name)
  try {
    const [redemption] = await getSystemDb()
      .select({ inviteId: earlyAccessInviteRedemptions.inviteId })
      .from(earlyAccessInviteRedemptions)
      .where(eq(earlyAccessInviteRedemptions.userId, user.id))
    await getSystemDb()
      .insert(crmIntakeOutbox)
      .values({
        id: generateObjectId("crmo"),
        userId: user.id,
        occurredAt: new Date(user.createdAt),
        payload: {
          email: user.email,
          ...(name ? { name } : {}),
          occurredAt: new Date(user.createdAt).toISOString(),
          externalId: user.id,
          ...(redemption ? { inviteId: redemption.inviteId } : {}),
        },
        nextAttemptAt: new Date(Date.now() + FIRST_SEND_DELAY_MS),
      })
      .onConflictDoNothing()
  } catch (error) {
    log.error({
      step: "crm-intake.record",
      message: "CRM intake: recording a sign-up failed",
      sqlState: sqlState(error),
    })
  }
}

/**
 * Records a sign-up that the early-access gate refused, as `app-waitlist`,
 * due now. It has no user. One email has at most one unsent row: a second
 * try before the send adds none. The row holds no name: nobody verified the
 * person, and the name is free text (CTX-2161). The sign-up row brings the
 * name later. A failure does not change the refusal, and the log names the
 * SQLSTATE only.
 */
export async function recordWaitlistForCrm(email: string): Promise<void> {
  const occurredAt = new Date()
  try {
    await getSystemDb()
      .insert(crmIntakeOutbox)
      .values({
        id: generateObjectId("crmo"),
        source: "app-waitlist",
        occurredAt,
        payload: {
          email: email.toLowerCase(),
          occurredAt: occurredAt.toISOString(),
        },
        nextAttemptAt: new Date(),
      })
      .onConflictDoNothing()
  } catch (error) {
    log.error({
      step: "crm-intake.record",
      message: "CRM intake: recording a waitlist sign-up failed",
      sqlState: sqlState(error),
    })
  }
}

/** The keys of the milestones that this process recorded (see `recordOnce`). */
const recordedMilestones = new Set<string>()

/**
 * Adds a row of `event`, due now, for each user that does not have one, and
 * returns the count of rows it added. The row keeps only its time, in
 * `occurred_at`: an event holds no content, so it has no payload.
 */
async function insertMilestones(
  event: CrmMilestone,
  rows: readonly { userId: string; occurredAt: Date }[],
): Promise<number> {
  if (rows.length === 0) return 0
  const added = await getSystemDb()
    .insert(crmIntakeOutbox)
    .values(
      rows.map(({ userId, occurredAt }) => ({
        id: generateObjectId("crmo"),
        source: event,
        userId,
        occurredAt,
        nextAttemptAt: new Date(),
      })),
    )
    .onConflictDoNothing()
    .returning({ id: crmIntakeOutbox.id })
  return added.length
}

/** The condition of a member who owns the organization. */
const isOwner = sql`'owner' = any(string_to_array(${members.role}, ','))`

/**
 * Records `event` now for the users that `usersOf` gives, once for each key
 * in this process: a later call with the same key returns at once, so a hot
 * path costs one set lookup. The unique row of each user and milestone makes
 * the record once for each user across processes. Only a deployment that
 * records sign-ups writes. A call inside an open org transaction writes
 * nothing, as an independent commit must not run inside it: a caller in a
 * transaction records through `afterOrgDbCommit`. A failure does not fail the
 * caller: the log names the SQLSTATE only, and the next call tries again.
 */
async function recordOnce(
  key: string,
  event: CrmMilestone,
  usersOf: () => Promise<string[]>,
): Promise<void> {
  if (
    recordedMilestones.has(key) ||
    !crmIntakeRecords(process.env) ||
    tryGetOrgDb()
  )
    return
  recordedMilestones.add(key)
  try {
    const occurredAt = new Date()
    const userIds = await usersOf()
    await insertMilestones(
      event,
      userIds.map((userId) => ({ userId, occurredAt })),
    )
  } catch (error) {
    recordedMilestones.delete(key)
    log.error({
      step: "crm-intake.record",
      message: "CRM intake: recording a milestone failed",
      event,
      sqlState: sqlState(error),
    })
  }
}

/** Records a milestone of one user: the MCP milestones of a user's own call. */
export function recordUserMilestone(
  userId: string,
  event: CrmMilestone,
): Promise<void> {
  return recordOnce(`${event}:user:${userId}`, event, async () => [userId])
}

/**
 * Records a milestone of an organization for each owner of it: the user who
 * made the organization, or who owns it now. A source connection and an
 * ingestion name no user, and an org API key has none.
 */
export function recordOrgMilestone(
  orgId: string,
  event: CrmMilestone,
): Promise<void> {
  return recordOnce(`${event}:org:${orgId}`, event, async () => {
    const owners = await getSystemDb()
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.organizationId, orgId), isOwner))
    return owners.map((owner) => owner.userId)
  })
}

/** Keeps the earliest time of each user. */
function keepEarliest(
  times: Map<string, Date>,
  userId: string,
  at: Date | null,
): void {
  if (!at) return
  const known = times.get(userId)
  if (!known || at < known) times.set(userId, at)
}

/** True when the outbox has no row of `source` for the user. */
function noRow(userId: SQLWrapper, source: CrmIntakeSource) {
  return notExists(
    getSystemDb()
      .select({ id: crmIntakeOutbox.id })
      .from(crmIntakeOutbox)
      .where(
        and(
          eq(crmIntakeOutbox.userId, userId),
          eq(crmIntakeOutbox.source, source),
        ),
      ),
  )
}

/**
 * Fills the outbox for the users from before the milestones (CTX-1991), from
 * the app's own data: a sign-up row for each user without one, and each
 * milestone that the data shows, at its earliest known time. The app keeps
 * no record of MCP queries, so `first-mcp-query` comes with the next
 * successful query. `mcp-connected` comes from the user's OAuth grants and
 * tokens. The organization milestones go to each owner: the first connected
 * connection of the organization (not a draft or a placeholder), and the
 * first repository ingestion done (the earliest `last_ingested_at`, as the
 * table keeps only the last time). The worker runs it at each start; a
 * second run adds no row, and a sent row is not sent again. The counts are of
 * the rows that it added.
 */
export async function backfillCrmIntake(): Promise<{
  signups: number
  milestones: number
}> {
  const db = getSystemDb()
  const usersWithoutSignup = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(noRow(users.id, "app-signup"))
  for (const user of usersWithoutSignup) await recordSignupForCrm(user)

  const connected = new Map<string, Date>()
  for (const table of [oauthConsents, oauthAccessTokens, oauthRefreshTokens]) {
    const grants = await db
      .select({ userId: table.userId, at: min(table.createdAt) })
      .from(table)
      .where(and(isNotNull(table.userId), noRow(table.userId, "mcp-connected")))
      .groupBy(table.userId)
    for (const grant of grants)
      if (grant.userId) keepEarliest(connected, grant.userId, grant.at)
  }

  const owners = await db
    .select({ userId: members.userId, orgId: members.organizationId })
    .from(members)
    .where(
      and(
        isOwner,
        or(
          noRow(members.userId, "source-connected"),
          noRow(members.userId, "workspace-ingested"),
        ),
      ),
    )
  const sourced = new Map<string, Date>()
  const ingested = new Map<string, Date>()
  for (const orgId of new Set(owners.map((owner) => owner.orgId))) {
    const { firstSource, firstIngestion } = await withOrgDbContext(
      orgId,
      async (orgDb) => {
        const sources = await orgDb
          .select({
            type: connections.type,
            config: connections.config,
            createdAt: connections.createdAt,
          })
          .from(connections)
          .where(eq(connections.orgId, orgId))
        const connectedAt = sources
          .filter(
            (source) =>
              storedConnectionStatus(source.type, source.config) ===
              "connected",
          )
          .map((source) => source.createdAt)
        const [ingestion] = await orgDb
          .select({ at: min(repositories.lastIngestedAt) })
          .from(repositories)
          .where(
            and(
              eq(repositories.orgId, orgId),
              isNotNull(repositories.lastIngestedHash),
            ),
          )
        return {
          firstSource: connectedAt.length
            ? new Date(Math.min(...connectedAt.map((at) => at.getTime())))
            : null,
          firstIngestion: ingestion?.at ?? null,
        }
      },
    )
    for (const owner of owners.filter((o) => o.orgId === orgId)) {
      keepEarliest(sourced, owner.userId, firstSource)
      keepEarliest(ingested, owner.userId, firstIngestion)
    }
  }

  const found: [CrmMilestone, Map<string, Date>][] = [
    ["mcp-connected", connected],
    ["source-connected", sourced],
    ["workspace-ingested", ingested],
  ]
  let milestones = 0
  for (const [event, times] of found)
    milestones += await insertMilestones(
      event,
      [...times].map(([userId, occurredAt]) => ({ userId, occurredAt })),
    )
  const counts = { signups: usersWithoutSignup.length, milestones }
  log.info({
    step: "crm-intake.backfill",
    message: "CRM intake: filled the outbox for existing users",
    ...counts,
  })
  return counts
}

/** The wait before the next try: 1 minute, doubled at each failed try, at most 1 hour. */
export function retryDelayMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 60 * 60_000)
}

/**
 * The rows to send: not sent, not refused, and one of these: a waitlist row;
 * the sign-up row of a user with a verified email; the milestone row of a
 * user whose sign-up row was sent. Anyone can sign up with the email of
 * another person, so a sign-up row waits until its owner verifies the email;
 * it is not sent and does not alert before. A user who never verifies leaves
 * a row that waits until the user is deleted. A waitlist row has no account
 * to verify, as with the waitlist form of the marketing site. The intake
 * knows a user only after the sign-up, so a milestone waits for it.
 */
function pending() {
  const t = crmIntakeOutbox
  const signup = alias(crmIntakeOutbox, "signup")
  return and(
    isNull(t.sentAt),
    isNull(t.failedAt),
    or(
      eq(t.source, "app-waitlist"),
      and(
        eq(t.source, "app-signup"),
        exists(
          getSystemDb()
            .select({ id: users.id })
            .from(users)
            .where(and(eq(users.id, t.userId), eq(users.emailVerified, true))),
        ),
      ),
      and(
        inArray(t.source, CRM_MILESTONES),
        exists(
          getSystemDb()
            .select({ id: signup.id })
            .from(signup)
            .where(
              and(
                eq(signup.userId, t.userId),
                eq(signup.source, "app-signup"),
                isNotNull(signup.sentAt),
              ),
            ),
        ),
      ),
    ),
  )
}

/** A row that no other worker sends now, with its `attempts` counted. */
async function claimDueRow(now: Date) {
  const t = crmIntakeOutbox
  const due = getSystemDb()
    .select({ id: t.id })
    .from(t)
    .where(and(pending(), lte(t.nextAttemptAt, now)))
    .orderBy(asc(t.nextAttemptAt))
    .limit(1)
    .for("update", { skipLocked: true })
  const [row] = await getSystemDb()
    .update(t)
    .set({
      attempts: sql`${t.attempts} + 1`,
      nextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS),
    })
    // A scalar subquery runs once (see `workspace-sandboxes.ts`).
    .where(eq(t.id, sql`(${due})`))
    .returning({
      id: t.id,
      source: t.source,
      userId: t.userId,
      payload: t.payload,
      occurredAt: t.occurredAt,
      attempts: t.attempts,
    })
  return row
}

/** The name of the user's first organization, when the user has one. */
async function organizationName(userId: string): Promise<string | undefined> {
  const [org] = await getSystemDb()
    .select({ name: organizations.name })
    .from(members)
    .innerJoin(organizations, eq(members.organizationId, organizations.id))
    .where(eq(members.userId, userId))
    .orderBy(asc(members.createdAt))
    .limit(1)
  return org ? shortName(org.name) : undefined
}

/** The HTTP status, or a fixed code when no response came. The body is not read. */
async function post(
  url: string,
  target: CrmIntakeTarget,
  body: string,
): Promise<number | "timeout" | "network"> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "CF-Access-Client-Id": target.clientId,
        "CF-Access-Client-Secret": target.clientSecret,
      },
      body,
      // An Access refusal can be a redirect to a login page: do not follow it.
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    })
    // Release the connection. Do not wait: the stream may never end.
    void response.body?.cancel().catch(() => {})
    return response.status
  } catch (error) {
    return error instanceof Error && error.name === "TimeoutError"
      ? "timeout"
      : "network"
  }
}

/**
 * Sends the due rows, one at a time, and records each result. A contact goes
 * to `target.url` (`/intake/v1/contacts`), a milestone to the `events` path
 * beside it as `{appUserId, event, occurredAt}`: 202 is sent;
 * 4xx other than 429 is a refusal, which stops the row and alerts; each other
 * result tries again later. Then it alerts when a row is older than 24 hours
 * and not sent. Each worker task can run it at the same time.
 */
export async function sendDueCrmRows(
  target: CrmIntakeTarget,
  now = new Date(),
): Promise<{ sent: number; retried: number; refused: number }> {
  const t = crmIntakeOutbox
  const eventsUrl = new URL("events", target.url).href
  const counts = { sent: 0, retried: 0, refused: 0 }
  for (let i = 0; i < 50; i++) {
    const row = await claimDueRow(now)
    if (!row) break
    const milestone = isCrmMilestone(row.source)
    let body: string
    if (milestone) {
      body = JSON.stringify({
        appUserId: row.userId,
        event: row.source,
        occurredAt: row.occurredAt?.toISOString(),
      })
    } else {
      // An unsent contact row has its payload: only the send clears it.
      let contact = row.payload as CrmIntakePayload
      if (row.attempts === 1 && row.source === "app-signup" && row.userId) {
        // The organization is added once, before the first try, so that each
        // try sends the same body and the intake stays idempotent.
        const company = await organizationName(row.userId)
        if (company) {
          contact = { ...contact, company }
          await getSystemDb()
            .update(t)
            .set({ payload: contact })
            .where(eq(t.id, row.id))
        }
      }
      body = JSON.stringify({ source: row.source, ...contact })
    }
    const status =
      Buffer.byteLength(body) > MAX_BODY_BYTES
        ? "too_large"
        : await post(milestone ? eventsUrl : target.url, target, body)
    const lastStatus = String(status)
    if (status === 202) {
      counts.sent++
      await getSystemDb()
        .update(t)
        .set({ sentAt: now, lastStatus, payload: null })
        .where(eq(t.id, row.id))
    } else if (
      status === "too_large" ||
      (typeof status === "number" &&
        status >= 400 &&
        status < 500 &&
        status !== 429)
    ) {
      counts.refused++
      await getSystemDb()
        .update(t)
        .set({ failedAt: now, lastStatus })
        .where(eq(t.id, row.id))
      log.error({
        step: "crm-intake.refused",
        message: REFUSED_ALERT_MESSAGE,
        outboxId: row.id,
        status: lastStatus,
      })
    } else {
      counts.retried++
      await getSystemDb()
        .update(t)
        .set({
          lastStatus,
          nextAttemptAt: new Date(now.getTime() + retryDelayMs(row.attempts)),
        })
        .where(eq(t.id, row.id))
    }
  }
  const stale = await getSystemDb().$count(
    t,
    and(pending(), lt(t.createdAt, new Date(now.getTime() - STALE_AFTER_MS))),
  )
  if (stale > 0)
    log.error({ step: "crm-intake.stale", message: STALE_ALERT_MESSAGE, stale })
  if (counts.sent + counts.retried + counts.refused > 0)
    log.info({
      step: "crm-intake.send",
      message: "CRM intake: sent the due sign-ups",
      ...counts,
    })
  return counts
}

/**
 * Claim a sent sign-up for the Internal flag. Leave an ordinary customer’s
 * CRM record alone until an operator sets a class or a non-customer flag
 * needs clearing. A pending lease also means a previous request may have
 * reached Twenty. Retry the current value even after a reset or a timeout.
 */
async function claimClassification(now: Date) {
  const t = crmIntakeOutbox
  const internal = sql<boolean>`${sql.raw(effectiveUserClassificationSql)} <> 'customer'`
  return getSystemDb().transaction(async (tx) => {
    const [row] = await tx
      .select({ id: t.id, appUserId: users.id, internal })
      .from(t)
      .innerJoin(users, eq(users.id, t.userId))
      .leftJoin(userClassifications, eq(userClassifications.userId, users.id))
      .where(
        and(
          eq(t.source, "app-signup"),
          isNotNull(t.sentAt),
          eq(users.emailVerified, true),
          or(
            lte(t.classificationDueAt, now),
            and(
              isNull(t.classificationDueAt),
              or(
                internal,
                isNotNull(userClassifications.override),
                isNotNull(t.crmInternal),
              ),
              sql`${t.crmInternal} is distinct from (${internal})`,
            ),
          ),
        ),
      )
      // Fresh changes first, then the longest waiting retries. An old
      // broken link must not hold back a new classification.
      .orderBy(
        sql`${t.classificationDueAt} asc nulls first`,
        asc(t.sentAt),
        asc(t.id),
      )
      .limit(1)
      .for("update", { of: t, skipLocked: true })
    if (!row) return
    const lease = new Date(now.getTime() + CLAIM_LEASE_MS)
    await tx
      .update(t)
      .set({ classificationDueAt: lease })
      .where(eq(t.id, row.id))
    return { ...row, lease }
  })
}

/**
 * Reconcile a bounded batch after normal deliveries. No network call holds a
 * transaction. Only the worker that owns the lease acknowledges it. A change
 * while a request is in flight makes the next pass send the new value.
 */
export async function sendCrmClassifications(
  target: CrmIntakeTarget,
  now = new Date(),
) {
  const t = crmIntakeOutbox
  const url = new URL("events", target.url).href
  for (let i = 0; i < 4; i++) {
    const row = await claimClassification(now)
    if (!row) break
    const { appUserId, internal } = row
    const status = await post(
      url,
      target,
      JSON.stringify({ event: "account-classification", appUserId, internal }),
    )
    await getSystemDb()
      .update(t)
      .set(
        status === 202
          ? { crmInternal: internal, classificationDueAt: null }
          : {
              classificationDueAt: new Date(now.getTime() + CRM_STATE_RETRY_MS),
            },
      )
      .where(and(eq(t.id, row.id), eq(t.classificationDueAt, row.lease)))
    if (status !== 202) {
      log.warn({
        step: "crm-intake.classification",
        message: "CRM intake will retry the account classification",
        status: String(status),
      })
      // A conflict concerns just this link. A service failure may affect every person.
      if (status !== 409) break
    }
  }
}

/**
 * Claim a sent sign-up whose account group (ADR-074 decision 8) differs from
 * the group that the CRM acknowledged, or whose retry is due. A user who was
 * never in a group has nothing to send. A pending lease also means that an
 * earlier request may have reached the CRM: the retry sends the current
 * group, so the CRM gets the newest group last.
 */
async function claimAccountLinks(now: Date) {
  const t = crmIntakeOutbox
  // Qualified: Drizzle writes a bare column name in the select list, and a
  // bare `user_id` in the subquery is the column of `account_links`.
  const group = accountGroupSql(sql`${t}.${sql.identifier(t.userId.name)}`)
  return getSystemDb().transaction(async (tx) => {
    const [row] = await tx
      .select({ id: t.id, appUserId: t.userId, accountIds: group })
      .from(t)
      .where(
        and(
          eq(t.source, "app-signup"),
          isNotNull(t.sentAt),
          or(
            lte(t.accountLinksDueAt, now),
            and(
              isNull(t.accountLinksDueAt),
              sql`${t.crmAccountIds} is distinct from ${group}`,
            ),
          ),
        ),
      )
      .orderBy(
        sql`${t.accountLinksDueAt} asc nulls first`,
        asc(t.sentAt),
        asc(t.id),
      )
      .limit(1)
      .for("update", { skipLocked: true })
    if (!row?.appUserId) return
    const lease = new Date(now.getTime() + CLAIM_LEASE_MS)
    await tx.update(t).set({ accountLinksDueAt: lease }).where(eq(t.id, row.id))
    return { ...row, appUserId: row.appUserId, lease }
  })
}

/**
 * Send the account group of each changed account, one account at a time,
 * apart from the milestones and the classification. Each account gets the
 * whole group, the primary first, or `[]` when it left its group: an unlink,
 * or the delete of another account of the group. No network call holds a
 * transaction, and only the worker that owns the lease acknowledges it. The
 * acknowledgment keeps the group that the request sent, so a change while a
 * request runs sends the new group at the next pass. A 409 (the CRM has no
 * single person for an account yet) concerns this account only; another
 * failure stops the pass. Each failure tries again after the retry time.
 */
export async function sendCrmAccountLinks(
  target: CrmIntakeTarget,
  now = new Date(),
) {
  const t = crmIntakeOutbox
  const url = new URL("events", target.url).href
  for (let i = 0; i < 10; i++) {
    const row = await claimAccountLinks(now)
    if (!row) break
    const accountIds = row.accountIds ?? []
    const status = await post(
      url,
      target,
      JSON.stringify({
        event: "account-links",
        appUserId: row.appUserId,
        accountIds,
      }),
    )
    await getSystemDb()
      .update(t)
      .set(
        status === 202
          ? { crmAccountIds: row.accountIds, accountLinksDueAt: null }
          : {
              accountLinksDueAt: new Date(now.getTime() + CRM_STATE_RETRY_MS),
            },
      )
      .where(and(eq(t.id, row.id), eq(t.accountLinksDueAt, row.lease)))
    if (status !== 202) {
      log.warn({
        step: "crm-intake.account-links",
        message: "CRM intake will retry the account links",
        status: String(status),
      })
      if (status !== 409) break
    }
  }
}

/**
 * Starts the send in the worker: at start, after the backfill, and then each
 * minute. It starts nothing, and returns false, on each deployment that must
 * not send.
 */
export function startCrmIntakeSender(env: Env = process.env): boolean {
  const target = crmIntakeTarget(env)
  if (!target) {
    if (crmIntakeRecords(env))
      log.error({
        step: "crm-intake.config",
        message:
          "CRM intake: CRM_INTAKE_URL is set, but the Access service token is not. The sign-ups wait in the outbox",
      })
    return false
  }
  let running = false
  let backfilled = false
  const pass = () => {
    if (running) return
    running = true
    void (async () => {
      if (!backfilled) {
        // One try for each start: a failure must not stop the sends.
        backfilled = true
        await backfillCrmIntake().catch((error: unknown) =>
          log.error({
            step: "crm-intake.backfill",
            message: "CRM intake: the backfill failed",
            sqlState: sqlState(error),
          }),
        )
      }
      await sendDueCrmRows(target)
      await sendCrmClassifications(target)
      await sendCrmAccountLinks(target)
    })()
      .catch((error: unknown) =>
        log.error({
          step: "crm-intake.send",
          message: "CRM intake: the send failed",
          sqlState: sqlState(error),
        }),
      )
      .finally(() => {
        running = false
      })
  }
  pass()
  setInterval(pass, 60_000).unref()
  return true
}
