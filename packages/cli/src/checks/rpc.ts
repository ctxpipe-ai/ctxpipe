export type JsonObject = Record<string, unknown>

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export const isHttpsUrl = (value: unknown): value is string => {
  if (typeof value !== "string") return false
  try {
    const url = new URL(value)
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["127.0.0.1", "[::1]"].includes(url.hostname))
    )
  } catch {
    return false
  }
}

/**
 * The `result` object of the JSON-RPC message `id` in a JSON or a
 * `text/event-stream` body. It throws for an error message, or when the
 * message or its result is missing.
 */
export async function rpcResult(
  response: Response,
  id: number,
  method: string,
): Promise<Record<string, unknown>> {
  const text = await response.text()
  const messages: unknown[] = (
    response.headers.get("content-type") ?? ""
  ).includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
    : [JSON.parse(text)]
  const message = messages.find(
    (candidate) => isObject(candidate) && candidate.id === id,
  )
  if (!isObject(message))
    throw new Error(`${method} gave no JSON-RPC message ${id}`)
  if (isObject(message.error))
    throw new Error(`${method} gave an error: ${String(message.error.message)}`)
  if (!isObject(message.result))
    throw new Error(`${method} gave no result object`)
  return message.result
}
