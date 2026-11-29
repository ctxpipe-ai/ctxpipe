/**
 * The place in `text` where the most of the distinct `terms` (lower case)
 * occur in `width` characters, the first such place on a tie. -1 when no
 * term occurs.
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
  let best = -1
  let bestCount = 0
  for (const [index, { at }] of places.entries()) {
    const seen = new Set<string>()
    for (const place of places.slice(index)) {
      if (place.at >= at + width) break
      seen.add(place.term)
    }
    if (seen.size > bestCount) {
      best = at
      bestCount = seen.size
    }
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

/**
 * At most `maxChars` of `text` around the place with the most of the
 * distinct `terms` (lower case; `queryWords`), with a quarter of the room
 * before it, and `…` where the cut left text out. With no term in the text,
 * its start. The cut snaps to a word boundary and never splits a surrogate
 * pair.
 */
export function snippetAround(
  text: string,
  terms: readonly string[],
  maxChars: number,
): string {
  if (text.length <= maxChars) return text
  const room = maxChars - 2
  const lead = Math.floor(room / 4)
  const at = densestMatch(text, terms, room - lead)
  let start = Math.max(0, Math.min(at - lead, text.length - room))
  if (start > 0) start = codePointStart(text, boundaryAfter(text, start, at))
  let end = Math.min(text.length, start + room)
  if (end < text.length)
    end = codePointStart(text, boundaryBefore(text, end, start))
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`
}
