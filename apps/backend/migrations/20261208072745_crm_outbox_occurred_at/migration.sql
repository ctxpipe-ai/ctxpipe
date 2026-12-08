-- The outbox rows from before CTX-1991 have no occurred_at. A read-only view
-- reads that column and never the payload, which the send clears. Fill it from
-- the best known time: the time in an unsent payload; for a sent sign-up row,
-- the user's sign-up time; for a sent waitlist row, the time it was enqueued,
-- which is the time of the refusal. A second run changes no row: it changes
-- only the rows where occurred_at is null, and each row that it changes gets a
-- time.
UPDATE "crm_intake_outbox" AS o
SET "occurred_at" = coalesce(
  (o."payload" ->> 'occurredAt')::timestamptz,
  (SELECT u."created_at" AT TIME ZONE 'UTC' FROM "users" AS u WHERE u."id" = o."user_id"),
  o."created_at"
)
WHERE o."occurred_at" IS NULL;
