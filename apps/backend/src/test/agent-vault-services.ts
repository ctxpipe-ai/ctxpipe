import { HttpResponse, http, type RequestHandler } from "msw"

/**
 * An Agent Vault API that records each services write: the vault and the
 * hosts of its rules, and each policy for the hosts that no rule names.
 */
export function agentVaultServices(address: string): {
  writes: { vault: string; hosts: string[] }[]
  policies: { vault: string; policy: string }[]
  handlers: RequestHandler[]
} {
  const writes: { vault: string; hosts: string[] }[] = []
  const policies: { vault: string; policy: string }[] = []
  return {
    writes,
    policies,
    handlers: [
      http.patch(
        `${address}/v1/vaults/:name/settings`,
        async ({ params, request }) => {
          const body = (await request.json()) as {
            unmatched_host_policy: string
          }
          policies.push({
            vault: String(params.name),
            policy: body.unmatched_host_policy,
          })
          return HttpResponse.json(body)
        },
      ),
      http.post(`${address}/v1/auth/login`, () =>
        HttpResponse.json({ token: "owner-token" }),
      ),
      http.post(`${address}/v1/credentials`, () =>
        HttpResponse.json({ set: [] }),
      ),
      http.put(
        `${address}/v1/vaults/:name/services`,
        async ({ params, request }) => {
          const body = (await request.json()) as {
            services: { host: string }[]
          }
          writes.push({
            vault: String(params.name),
            hosts: body.services.map((service) => service.host),
          })
          return HttpResponse.json({ vault: params.name, servicesCount: 0 })
        },
      ),
    ],
  }
}
