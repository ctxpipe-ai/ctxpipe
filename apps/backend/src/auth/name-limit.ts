import { APIError } from "better-auth/api"

/** The most characters (code points) of an organization name or a user name (CTX-2159). Emails show both. */
const MAX_NAME_LENGTH = 100

/**
 * Refuses a name that is too long. Better Auth does not check the type of a
 * name in `/update-user`, so a name that is not text is refused too. A request
 * without a name passes.
 */
export function assertNameLength(
  kind: "organization" | "user",
  name: unknown,
): void {
  if (name === undefined) return
  if (typeof name === "string" && Array.from(name).length <= MAX_NAME_LENGTH)
    return
  throw new APIError("BAD_REQUEST", {
    message: `The ${kind} name must be text of at most ${MAX_NAME_LENGTH} characters.`,
  })
}

/**
 * The name of a new user. The name from a social provider is cut to the limit,
 * because the person cannot change it at the sign-in. Each other name that is
 * too long is refused. `path` is the Better Auth endpoint.
 */
export function newUserName(name: string, path: string | undefined): string {
  if (path === "/callback/:id" || path === "/sign-in/social")
    return Array.from(name).slice(0, MAX_NAME_LENGTH).join("")
  assertNameLength("user", name)
  return name
}
