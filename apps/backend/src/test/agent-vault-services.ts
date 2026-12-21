import { HttpResponse, http, type RequestHandler } from "msw"

/**
 * An Agent Vault API that records each services write: the vault and the
 * hosts of its rules. The services list gives each vault its `kept`
 * services (for example the channel rule of a nitro session vault).
 */
export function agentVaultServices(
  address: string,
  kept: { name: string; host: string }[] = [],
): {
  writes: { vault: string; hosts: string[] }[]
  handlers: RequestHandler[]
} {
  const writes: { vault: string; hosts: string[] }[] = []
  return {
    writes,
    handlers: [
      http.post(`${address}/v1/auth/login`, () =>
        HttpResponse.json({ token: "owner-token" }),
      ),
      http.get(`${address}/v1/vaults/:name/services`, ({ params }) =>
        HttpResponse.json({
          vault: params.name,
          services: kept.map((service) => ({
            ...service,
            auth: { type: "passthrough" },
          })),
        }),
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
