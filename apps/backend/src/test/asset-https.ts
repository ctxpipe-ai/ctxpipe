import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"

type AssetAnswer = {
  status: number
  headers?: Record<string, string>
  body?: string
}

/**
 * A stand-in for `request` of `node:https`, which the attachment download
 * binds at import, so msw cannot answer it. `answer` gets the URL and the
 * headers of each request. Use it with a fake `lookup` of `node:dns/promises`.
 */
export function assetHttpsRequest(
  answer: (url: string, headers: Record<string, string>) => AssetAnswer,
) {
  return (
    url: URL,
    options: { headers: Record<string, string> },
    onResponse: (response: PassThrough) => void,
  ) =>
    Object.assign(new EventEmitter(), {
      setTimeout: () => undefined,
      destroy: () => undefined,
      end: () => {
        const {
          status,
          headers = {},
          body = "",
        } = answer(url.href, options.headers)
        const response = Object.assign(new PassThrough(), {
          statusCode: status,
          headers,
        })
        onResponse(response)
        queueMicrotask(() => response.end(body))
      },
    })
}
