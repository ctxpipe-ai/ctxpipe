import { FetchInterceptor } from "@mswjs/interceptors/fetch/web"
import type { RequestHandler } from "msw"
import { defineNetwork, InterceptorSource } from "msw/experimental"

type Interceptor = ConstructorParameters<
  typeof InterceptorSource
>[0]["interceptors"][number]

/**
 * An MSW network for `bun test`. The `setupServer` of `msw/node` intercepts
 * Node's sockets, and Bun's fetch does not use them, so its requests would
 * go to the real network (mswjs/msw#2811). This network replaces the global
 * fetch instead. A request that no handler answers fails.
 */
export function setupFetchMocks(...handlers: RequestHandler[]) {
  // The same class at run time. Its types come from the browser build of the
  // interceptors, and msw names the Node build, whose private field makes
  // the two types differ.
  const fetchInterceptor = new FetchInterceptor() as unknown as Interceptor
  return defineNetwork({
    sources: [new InterceptorSource({ interceptors: [fetchInterceptor] })],
    handlers,
    onUnhandledFrame: "error",
  })
}
