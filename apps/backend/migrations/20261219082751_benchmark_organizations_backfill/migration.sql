-- The eval hydrate (apps/backend/evals/knowledge/hydrate.ts) made these
-- organizations for benchmarks before it flagged the organizations that it
-- makes (ADR-074 decision 7). The knowledge evals use the id
-- `org_knowledge_eval`, and the OrgBench stack uses `org_orgbench_<twin>`.
-- The app never makes such an id: `generateObjectId` gives `org_` and 26
-- base32 characters with no other `_`, and the ids from before it have no
-- `org_`. Thus no other organization matches. A second run changes no row.
INSERT INTO "organization_classifications" ("organization_id", "benchmark")
SELECT "id", true
FROM "organizations"
WHERE "id" = 'org_knowledge_eval' OR "id" LIKE 'org\_orgbench\_%'
ON CONFLICT ("organization_id") DO UPDATE SET "benchmark" = true
WHERE NOT "organization_classifications"."benchmark";
