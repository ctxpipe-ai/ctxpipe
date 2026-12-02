import { ensureDatabase, localAppRole } from "./postgres.mjs"
import { pgQuery, serve } from "./shared.mjs"

await serve(import.meta.url, async () => {
  // A local database: apply the pending migrations. The app role cannot
  // read the migration journal, so the query below cannot see them.
  if (localAppRole()) ensureDatabase()
  const [row] = await pgQuery(
    "SELECT to_regclass('public.workspaces') AS workspaces, to_regclass('openworkflow.workflow_runs') AS workflows",
  )
  if (!row?.workspaces || !row.workflows)
    throw new Error(
      "The database at DATABASE_URL has no migrations. Run pnpm db:migrate.",
    )
})
