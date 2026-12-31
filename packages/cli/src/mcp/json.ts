import { isObject, type JsonObject } from "../checks/rpc.js"
export { isObject, type JsonObject }

export function parseJsonObject(value: string | null): JsonObject {
  if (value == null) return {}

  try {
    const parsed: unknown = JSON.parse(value)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
