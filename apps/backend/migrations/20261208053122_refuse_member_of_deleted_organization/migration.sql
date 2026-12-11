-- No new member joins an organization that admin.delete-user deletes
-- (organization_deletions). Drizzle cannot express a trigger, so this is
-- hand-written. The KEY SHARE lock of the organization row waits for the
-- delete job, which locks the row FOR UPDATE when it writes the marker. The
-- check after the lock is a new statement, so it sees the committed marker.
CREATE FUNCTION "refuse_member_of_deleted_organization"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM 1 FROM "public"."organizations" WHERE "id" = NEW."organization_id" FOR KEY SHARE;
	IF EXISTS (SELECT 1 FROM "public"."organization_deletions" WHERE "organization_id" = NEW."organization_id") THEN
		RAISE EXCEPTION 'The organization % is being deleted', NEW."organization_id" USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "refuse_member_of_deleted_organization" BEFORE INSERT ON "members" FOR EACH ROW EXECUTE FUNCTION "refuse_member_of_deleted_organization"();
