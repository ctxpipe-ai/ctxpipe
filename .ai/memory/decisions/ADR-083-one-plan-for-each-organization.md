# ADR-083: One plan for each organization, set by an outside billing service

**Status:** Accepted 2026-12-29 | **Date:** 2026-12-29 | **Tags:** billing, plan, organization, webhook, security, self-host

Ticket: [CTX-2375](https://linear.app/ctxpipe/issue/CTX-2375).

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

## Consequences

- A plan does not limit anything yet. The source limit and the pause of ingestion come in the next change of the same ticket, which amends this ADR.
- A change of prices or of the payment provider needs no change of ctxpipe.
- To rotate the secret, change it in ctxpipe and in the billing service together. Between the two changes, a plan request gets 401 and the billing service must send it again.
