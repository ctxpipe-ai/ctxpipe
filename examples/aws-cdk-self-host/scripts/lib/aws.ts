import { FetchHttpHandler } from "@smithy/fetch-http-handler"

/**
 * The config of each AWS SDK client of the scripts. The fetch handler (not
 * Node HTTPS) lets a test fake the AWS API with MSW. The handler buffers each
 * response body: under Bun, the SDK otherwise reads an empty stream.
 */
export function clientConfig(region: string) {
  return {
    region,
    requestHandler: new FetchHttpHandler({
      requestTimeout: 60_000,
      customFetch: (async (input, init) => {
        const response = await fetch(input, init)
        return new Response(await response.arrayBuffer(), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      }) as typeof fetch,
    }),
  }
}
