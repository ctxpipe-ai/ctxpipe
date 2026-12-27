import { HttpResponse, http } from "msw"

import type {
  DatadogCatalog,
  DatadogConnectorStatus,
} from "@/features/connectors/queries/datadog-connector"

/** The teams, services, and notebooks that the story connection can read. */
export const datadogStoryCatalog: DatadogCatalog = {
  teams: ["payments", "platform", "storefront"],
  services: ["checkout-api", "ledger", "search-indexer", "web-store"],
  notebooks: [
    { id: 4821907, name: "Checkout latency runbook" },
    { id: 5130442, name: "Ledger failover steps" },
  ],
  truncated: false,
}

export const datadogStoryStatus = (
  overrides: Partial<DatadogConnectorStatus> = {},
): DatadogConnectorStatus => ({
  status: "installed",
  site: "datadoghq.eu",
  organizationName: "Acme Production",
  ...overrides,
})

export function datadogStatusHandler(status: DatadogConnectorStatus) {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname.endsWith(
        "/api/v1/connectors/datadog/status",
      ),
    () => HttpResponse.json(status),
  )
}

export function datadogCatalogHandler(catalog = datadogStoryCatalog) {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname.endsWith(
        "/api/v1/connectors/datadog/catalog",
      ),
    () => HttpResponse.json(catalog),
  )
}
