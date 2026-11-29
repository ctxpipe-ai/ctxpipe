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
        // Node rejects a body on these statuses (S3 DeleteBucket gives 204).
        const body = [101, 204, 205, 304].includes(response.status)
          ? null
          : await response.arrayBuffer()
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      }) as typeof fetch,
    }),
  }
}

/** The name of an AWS SDK error, for example `NoSuchBucket`. */
export const errorName = (error: unknown) => (error as { name?: string }).name
