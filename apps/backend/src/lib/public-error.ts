/**
 * An error whose message our code wrote for the person who reads it, for
 * example about a missing setting or a refused chat turn. The message of any
 * other error is for the log: the product shows a general text in its place.
 */
export class PublicError extends Error {
  override name = "PublicError"
  /** A code for a client that tells such errors apart. */
  readonly code?: string
}
