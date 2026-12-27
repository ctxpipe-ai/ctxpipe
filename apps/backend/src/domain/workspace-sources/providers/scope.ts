import type { z } from "zod"

/**
 * The scope part of one `.ctxpipe/sources.yaml` entry for one provider.
 * The scope is the entry without `id`, `provider`, and `connection`.
 *
 * This module imports only `zod`, so the UI can import it too.
 */
export type SourceScopeDefinition<
  S extends Record<string, unknown> = Record<string, unknown>,
  C extends string | null = string | null,
> = {
  /**
   * The `connections.type` that a source of this provider must use. Null: a
   * source of this provider has no connection (plain git).
   */
  connectionType: C
  /**
   * True when its sources sync content on a schedule: the connection card has
   * "Sync now". GitHub sources read the repositories as they are, and Slack
   * captures messages on demand.
   */
  syncsContent: boolean
  /** The label for one provider, for example "Confluence". */
  label: string
  schema: z.ZodType<S>
  /** A short summary for settings and "Used in", for example "3 spaces". */
  summarize(scope: S): string
}
