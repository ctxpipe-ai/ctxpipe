/**
 * The place in `text` where the most of the distinct `terms` (lower case)
 * occur in `width` characters, the first such place on a tie. -1 when no
 * term occurs. One pass over the places of the terms.
 */
function densestMatch(
  text: string,
  terms: readonly string[],
  width: number,
): number {
  const lower = text.toLowerCase()
  const places: Array<{ at: number; term: string }> = []
  for (const term of terms) {
    for (
      let at = lower.indexOf(term);
      at >= 0;
      at = lower.indexOf(term, at + 1)
    )
      places.push({ at, term })
  }
  places.sort((a, b) => a.at - b.at)
  const inWindow = new Map<string, number>()
  let end = 0
  let best = -1
  let bestCount = 0
  for (const { at, term } of places) {
    for (; end < places.length; end += 1) {
      const next = places[end] as (typeof places)[number]
      if (next.at >= at + width) break
      inWindow.set(next.term, (inWindow.get(next.term) ?? 0) + 1)
    }
    if (inWindow.size > bestCount) {
      best = at
      bestCount = inWindow.size
      if (bestCount === terms.length) break
    }
    const left = (inWindow.get(term) ?? 1) - 1
    if (left) inWindow.set(term, left)
    else inWindow.delete(term)
  }
  return best
}

/** The lower-case words of a query with three or more letters or digits. */
export function queryWords(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? [])]
}

/** A word boundary near `at`: the place after a space within 24 characters. */
function boundaryAfter(text: string, at: number, limit: number): number {
  const space = text.slice(at, Math.min(at + 24, limit)).search(/\s/)
  return space < 0 ? at : at + space + 1
}

function boundaryBefore(text: string, at: number, floor: number): number {
  const before = text.slice(Math.max(floor, at - 24), at)
  const space = before.search(/\s\S*$/)
  return space < 0 ? at : at - before.length + space
}

/** `at` moved back when it would split a surrogate pair. */
function codePointStart(text: string, at: number): number {
  const code = text.charCodeAt(at)
  return at > 0 && code >= 0xdc00 && code <= 0xdfff ? at - 1 : at
}

/** The room of a cut of `maxChars`, and the part of it before the match. */
function roomOf(maxChars: number): { room: number; lead: number } {
  const room = maxChars - 2
  return { room, lead: Math.floor(room / 4) }
}

/**
 * At most `maxChars` of `text` around the character `at`, with a quarter of
 * the room before it, and `…` where the cut left text out. With `at` -1,
 * the start of the text. The cut snaps to a word boundary and never splits
 * a surrogate pair.
 */
export function cutAt(text: string, at: number, maxChars: number): string {
  if (text.length <= maxChars) return text
  const { room, lead } = roomOf(maxChars)
  let start = Math.max(0, Math.min(at - lead, text.length - room))
  if (start > 0) start = codePointStart(text, boundaryAfter(text, start, at))
  let end = Math.min(text.length, start + room)
  if (end < text.length)
    end = codePointStart(text, boundaryBefore(text, end, start))
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`
}

/**
 * `cutAt` around the place with the most of the distinct `terms` (lower
 * case; `queryWords`). With no term in the text, its start.
 */
export function snippetAround(
  text: string,
  terms: readonly string[],
  maxChars: number,
): string {
  if (text.length <= maxChars) return text
  const { room, lead } = roomOf(maxChars)
  return cutAt(text, densestMatch(text, terms, room - lead), maxChars)
}
