-- The place of each row that exists is from the last sign-in (CTX-2167). The
-- new column gave it the time of the migration. A second run changes no row.
UPDATE "user_last_sign_in"
SET "place_recorded_at" = "signed_in_at"
WHERE "signed_in_at" < "place_recorded_at";
