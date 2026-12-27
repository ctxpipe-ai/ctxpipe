/**
 * The body of a provider answer, or null when it is larger than `maxBytes`.
 * The read stops at the limit, so one provider answer cannot fill the memory
 * of the backend or the worker.
 */
export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
): Promise<Buffer | null> {
  // The cancel is not awaited: a stream can wait for its source to stop,
  // and the caller must not wait for that.
  if (Number(response.headers.get("content-length")) > maxBytes) {
    response.body?.cancel().catch(() => {})
    return null
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  for (;;) {
    const next = await reader?.read()
    if (!next || next.done) return Buffer.concat(chunks)
    size += next.value.byteLength
    if (size > maxBytes) {
      reader?.cancel().catch(() => {})
      return null
    }
    chunks.push(next.value)
  }
}

/** Read the JSON body of a provider answer, at most `maxBytes`. */
export async function readBoundedJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const bytes = await readBoundedBytes(response, maxBytes)
  if (!bytes)
    throw new Error(`The provider answer is larger than ${maxBytes} bytes`)
  return JSON.parse(bytes.toString("utf8"))
}
