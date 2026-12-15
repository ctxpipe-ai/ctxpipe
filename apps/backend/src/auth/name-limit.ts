import { APIError } from "better-auth/api"

/** The most characters (code points) of an organization name or a user name (CTX-2159). Emails show both. */
const MAX_NAME_LENGTH = 100

/** Refuses a name that is too long. A name that is not in the request passes. */
export function assertNameLength(
  kind: "organization" | "user",
  name: unknown,
): void {
  if (typeof name !== "string" || Array.from(name).length <= MAX_NAME_LENGTH)
    return
  throw new APIError("BAD_REQUEST", {
    message: `The ${kind} name can have at most ${MAX_NAME_LENGTH} characters.`,
  })
}

/** The name, cut to the limit: a person cannot change the name that a social provider gives at sign-in. */
export function shortenName(name: string): string {
  return Array.from(name).slice(0, MAX_NAME_LENGTH).join("")
}
