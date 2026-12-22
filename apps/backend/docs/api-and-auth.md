# API, auth and agent tool rules

Rules for backend routes, Better Auth, service tokens and agent tools.

## Share domain services between REST routes and MCP tools; do not duplicate logic
- **Rule:** shared between REST routes and MCP tools
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Fix @hono/zod-openapi typing in the dependency patch; do not override createRoute in app code
- **Rule:** Do not override `createRoute` in app code. Fix typing in the dependency patch, with minimal const-generic and schema-inference relaxations that keep `c.req.valid("json")` typed. Keep request and response aligned: when you relax request-body typing, also relax the response `ExtractContent` (shared helper), or responses become `TypedResponse<never, ...>`. In declaration patches, do not index `Record<"schema", any>` (inference collapses to `any`); use `Record<"schema", infer Schema>` and infer input, output and content from `Schema`.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (three entries)

## Agent-callable tools only in src/tools, one *Tool export per file; helpers in src/lib
- **Rule:** Put only agent-callable tools in `src/tools`; shared helpers go in `src/lib` (or similar), and graph-specific instructions and nodes in `src/graphs/<graphName>/`. Each tool file exports only its single `*Tool` entry point (inline handler and schema). Serialize structured tool output to TOON before it goes to the LLM, to use fewer tokens.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (four entries)

## OpenRouter model tiers: keep the fast, medium and high MODEL_*_NAME defaults of OpenRouter settings; do not revert them
- **Rule:** when the model settings choose OpenRouter (`MODEL_PROVIDER=openrouter`, or `openai-like` with a URL on `openrouter.ai`), unset `MODEL_*_NAME` defaults are fast `openai/gpt-6-luna?reasoning.effort=high`, medium `openai/gpt-6-luna?reasoning.effort=xhigh`, and high `openai/gpt-6-luna?reasoning.effort=xhigh`. The fast tier is the low slot. Do not revert these to GPT-5.6 Terra. No other provider gets them ([CTX-2079](https://linear.app/ctxpipe/issue/CTX-2079)): Bedrock has its own fast default (`BEDROCK_DEFAULT_FAST_MODEL`), and each other provider must set `MODEL_FAST_NAME`. The OpenRouter tier table lives only in `modelTierSpecs.ts` (`tierModelNames`). `packages/aws-cdk/src/internal/knowledge-plane-settings.ts` holds the Bedrock default and the rule of which provider has defaults (`tierDefaultsProvider`, `missingModelSettings`). Workspace chat reads the tiers from `tierModelNames`. Do not add a second table of model ids.
- **Category:** convention
- **Date:** 2026-09-28
- **Source:** product default model update; amended 2026-12-21 (CTX-2079, CTO: no self-host default points at OpenRouter)

## No code default for AUTH_SECRET; require it from the environment, at least 32 characters
- **Rule:** no code-level default `AUTH_SECRET`; require explicit env, minimum 32 characters
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Better Auth trusted origins: strict same-origin when AUTH_ALLOWED_ORIGINS is unset
- **Rule:** when `AUTH_ALLOWED_ORIGINS` unset, restrict to strict same-origin from auth base URL; for `/.auth/*` resolve auth config by request origin for self-hosted deployments
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Better Auth tooling owns the auth tables; do not hand-write them as Drizzle schema
- **Rule:** Better Auth tooling manages the auth database objects; do not hand-write them as Drizzle schema. The generated Drizzle exports are in `apps/backend/src/db/schema/auth.ts`; compose them in `schema.ts` and pass `{ ...schema, ...relations }` to `drizzleAdapter(...)` for plural auth models.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md (two entries)

## Codesearch gets the org from a signed backend JWT claim, never from a mock or a request field
- **Rule:** backend signs short-lived EdDSA bearer JWTs for codesearch with its private key and a `kid` ([ADR-080](../../../.ai/memory/decisions/ADR-080-codesearch-tokens-signed-with-an-ed25519-key.md)); codesearch validates signature (public keys only) + issuer + audience, scopes repo access by `orgId` claim (no `MOCK_ORG_ID`)
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Agent tool schemas never accept orgId; take the org from the trusted session context
- **Rule:** LLM tool schemas must not accept `orgId`; tools get org from trusted Hono context via `getContext()` → `session.activeOrganizationId`, then apply SQL org filters
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md

## Mount explicit backend routes first; the UI proxy catch-all registers last
- **Rule:** mount explicit backend routes first. `registerUiRoutes` (`apps/backend/src/routes/ui.ts`), called last in `app.ts`, adds the final `app.all("*")` that proxies unknown paths to `UI_PROXY_URL` with Hono `proxy()`; it aborts after `UI_PROXY_TIMEOUT_MS` (15 s) and returns 504. The auth middleware is in `withAuth.ts` (`withCookieAuth`, `withBearerAuth`, `requireAuth`, `withNetworkOrgContext`) and is applied with `.use("*", …)` in `src/routes/v1/index.ts`. Global middleware does no path-prefix checks.
- **Category:** convention
- **Date:** 2026-08-11
- **Source:** migrated from patterns.md
