# ADR-083: One plan for each organization, set by an outside billing service

**Status:** Accepted 2026-12-29 | **Date:** 2026-12-29 | **Tags:** billing, plan, organization, webhook, security, self-host

Tickets: [CTX-2375](https://linear.app/ctxpipe/issue/CTX-2375), [CTX-2393](https://linear.app/ctxpipe/issue/CTX-2393) (item 14).

## Context

A deployment of ctxpipe can need a plan for each organization. This repository is public, and most deployments are self-hosted and need no plan. Prices, payments and invoices change for reasons that have no relation to the product.

## Decision

1. **ctxpipe holds one plan for each organization, and nothing about money.** A plan is a name, a source limit (or no limit) and a state (`active` or `ingestion_paused`). It is one row of `organization_plans`, under the org isolation policy, and it goes with its organization. ctxpipe knows no price, no payment and no invoice.
2. **An outside billing service sets the plan.** It is the only writer. ctxpipe never asks it for a plan, so a billing service that is down changes nothing in ctxpipe.
3. **Off is the default.** `BILLING_URL` and `BILLING_SECRET` are both set, or neither. When they are unset, there is no Billing link, the plan endpoint answers 404 (`billing_off`), and nothing is limited. This is the state of each self-hosted deployment.
4. **No plan means no limit**, also when billing is on.
5. **One shared secret, and one key for each direction.** HKDF-SHA256 derives each key from the UTF-8 bytes of the secret, with no salt, 32 bytes long, and the `info` `ctxpipe-billing-link-v1` or `ctxpipe-billing-plan-v1`. A signature of one direction is thus not valid for the other. The tests hold vectors that the billing service must match.
6. **The link.** `GET /<org>/api/v1/billing` sends an owner or an admin to `<BILLING_URL>/start?token=<payload>.<signature>`. An API key gets 403. The token lasts 120 seconds. The billing service checks that the `Referer` has the origin of the app, so the link and the redirect set no referrer policy. The `email` of the token is the address of the account. A social sign-in can give an address that nobody proved, so the billing service must not use it as proof of identity.
7. **The plan request.** `PUT /api/v1/webhook/billing/organizations/<id>` has a hex HMAC-SHA256 of the timestamp, the method, the path and the raw body. A timestamp more than 300 seconds from now gets 401.
8. **The newest `asOf` stays, and the first `ref` stays.** A request with an older `asOf` changes no plan. `asOf` has at most milliseconds. It can still set the first `ref`, the opaque reference of the billing service. One SQL statement does both, so two requests at the same time get the same `ref`. The answer always holds what is stored.
9. **The operator console reads the plans** in the view `console_read.organization_plans`, with no `ref` ([ADR-074](ADR-074-operator-jobs-and-the-console-database-role.md)).

10. **The source limit counts the sources of all Workspaces of the organization together.** Each source file (or legacy entry) that ctxpipe can read is one source, so a repository in two Workspaces counts twice. A source that is not valid, is out of access, or has no connection any more does not count.
11. **The check is where ctxpipe reads the source files.** A commit can add a source, so a check in the dialog is not sufficient. The projection reads the plan and gives the places under a lock for the organization, so a plan that changes at the same time cannot leave a source on the old limit. A source with no place gets the status `over_limit`: no ingestion, no sync and no backfill starts for it, and what ctxpipe read before stays readable. Nothing is deleted. The access check still runs, so code that the connection cannot read any more is not served.
12. **The oldest sources keep their place.** The order is the creation time of the source row, then its id. A projection does not change them, and a source file that moves keeps both. When a place gets free, the oldest waiting source starts by itself: hydrate, the hourly tip check and each plan request look for it. It is ingested again also when ctxpipe ingested it before, because it can have missed commits. The column `missed_changes` keeps this need until the ingestion is requested.
13. **A pause holds the runs that ingest or sync; it does not drop them.** Each such run waits for a signal that the plan request sends when the state is not `ingestion_paused`. Each tip check of the organization also sends it when no pause applies. A run that waits has no worker slot. The plan request applies its limit before it sends the signal, and a run that waited checks the limit again. A later change of the same repository joins the run that waits. A timeout of one day covers a lost signal. The daily full sync does not start during a pause, and the next one covers it. A re-ingestion upgrade is refused (one that was approved before waits), and a Slack mention gets the answer that capture is not available now; the thread does not name the plan, because each member of the channel reads it. Hydrate, search, MCP, chat and all reads go on.
14. **Each organization has its own switch, and it is off by default.** Billing applies to an organization only when the deployment has a billing service and the feature `billing` of the organization is `on` in `org_features` ([ADR-069](ADR-069-knowledge-plane-evals-and-rollout.md)). With no row, the feature is `off`. While it is off, the organization has no Billing link, the link route answers 404, and no limit and no pause applies. A plan request still stores the plan, so the plan is ready when the feature goes on. The reviewed hosted config turns the feature on or off, and the operator job `admin.set-org-feature` only turns it off. After a change, the next tip check of the organization (each hour, or earlier) applies it: a source that was over the limit starts, and a run that a pause held goes on.

## Consequences

- With no billing service, no code reads a plan or the feature `billing`, and no run gets a step for the pause.
- With billing on for an organization that has no plan, ctxpipe reads the plan and finds no limit. No source changes its status.
- When a deployment turns billing off, a source that was `over_limit` starts again at the next commit of its Workspace.
- A repository that no source names has no limit: the limit counts sources.
- A change of prices or of the payment provider needs no change of ctxpipe.
- To rotate the secret, change it in ctxpipe and in the billing service together. Between the two changes, a plan request gets 401 and the billing service must send it again.
