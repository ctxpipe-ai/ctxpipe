/**
 * An error whose message our code wrote for the person who reads it, for
 * example about a missing setting. The message of any other error is for the
 * log: the product shows a general text in its place.
 */
export class PublicError extends Error {
  override name = "PublicError"
}

/**
 * True for a {@link PublicError}, also when a workflow step failed with it:
 * the step gives a new error with the same message and the first error as its
 * cause, and a replay keeps only the name of that cause.
 */
export function isPublicError(error: unknown): error is Error {
  const named = (value: unknown) =>
    value instanceof Error && value.name === "PublicError"
  return named(error) || (error instanceof Error && named(error.cause))
}
