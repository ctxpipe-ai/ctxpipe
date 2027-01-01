/**
 * An error whose message our code wrote for the person who reads it, for
 * example the reason of a failed upgrade. The message of any other error is
 * for the log: the product shows a general text in its place.
 */
export class PublicError extends Error {
  override name = "PublicError"
}
