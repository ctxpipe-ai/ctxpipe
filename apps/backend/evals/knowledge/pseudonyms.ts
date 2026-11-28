/**
 * Stable pseudonyms for the people of an org twin (CTX-1661). Each person
 * gets `person-0001`, `person-0002`, … in the order in which the corpus
 * step first sees the person, so the same plan gives the same pseudonyms.
 * The text scrub replaces each known name and login, each email address,
 * and each avatar link, so no real name, email address or user id stays in
 * a file of the twin.
 *
 * A login or a name that is also a common word or a literal of code (the
 * GitHub login `null`, `ghost` or `undefined`, or a short word such as
 * `abc` or `bg`) is replaced only as an `@` mention. In free text it stays: else the
 * scrub changes each `null` of each file (CTX-1661). A first name that is a
 * common word (`Will`, `May`) stays in free text for the same reason.
 */
export class Pseudonyms {
  private readonly byKey = new Map<string, string>()
  /** A full name or a login, in lower case, to its pseudonym. */
  private readonly names = new Map<string, string>()
  /** One capitalized word of a full name (a first name), to its pseudonym. */
  private readonly words = new Map<string, string>()
  /** A name that is a common word, in lower case: only its `@` mention goes. */
  private readonly mentions = new Map<string, string>()
  private patterns: {
    names: RegExp | null
    words: RegExp | null
    mentions: RegExp | null
  } | null = null

  /** The pseudonym of `key` (for example `zulip:11` or `github:bob`). */
  add(key: string, names: string[]): string {
    let pseudonym = this.byKey.get(key)
    if (!pseudonym) {
      pseudonym = `person-${String(this.byKey.size + 1).padStart(4, "0")}`
      this.byKey.set(key, pseudonym)
    }
    for (const name of names.map((item) => item.trim())) {
      // A name of one character is not a name that identifies a person.
      if (name.length < 2) continue
      if (isCommonWord(name)) {
        this.mentions.set(name.toLowerCase(), pseudonym)
        continue
      }
      this.names.set(name.toLowerCase(), pseudonym)
      // The words of a full name, so that a first name alone goes too.
      const words = name.includes(" ") ? name.split(/\s+/) : []
      for (const word of words)
        if (
          /^\p{Lu}\p{L}{2,}$/u.test(word) &&
          !COMMON_WORDS.has(word.toLowerCase())
        )
          // A word of two people names neither of them.
          this.words.set(
            word,
            this.words.get(word) === undefined ||
              this.words.get(word) === pseudonym
              ? pseudonym
              : "someone",
          )
    }
    this.patterns = null
    return pseudonym
  }

  get count(): number {
    return this.byKey.size
  }

  of(key: string): string | undefined {
    return this.byKey.get(key)
  }

  /** The pseudonym of a known full name or login, in any case. */
  named(name: string): string | undefined {
    const key = name.trim().toLowerCase()
    return this.names.get(key) ?? this.mentions.get(key)
  }

  scrub(text: string): string {
    this.patterns ??= {
      names: alternation([...this.names.keys()], "giu"),
      words: alternation([...this.words.keys()], "gu"),
      mentions: alternation([...this.mentions.keys()], "giu", "@"),
    }
    let result = text
      .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
      .replace(/https?:\/\/[\w.-]*gravatar\.com\/avatar\/[^\s)]+/g, "[avatar]")
      .replace(/\/avatar\/\d+/g, "/avatar/[person]")
    const { names, words, mentions } = this.patterns
    if (mentions)
      result = result.replace(
        mentions,
        (match) =>
          `@${this.mentions.get(match.slice(1).toLowerCase()) ?? match.slice(1)}`,
      )
    if (names)
      result = result.replace(
        names,
        (match) => this.names.get(match.toLowerCase()) ?? match,
      )
    if (words)
      result = result.replace(words, (match) => this.words.get(match) ?? match)
    return result
  }
}

/**
 * One expression for all `items` as whole words, the longest first, each
 * after `prefix` (for example `@`).
 */
function alternation(
  items: string[],
  flags: string,
  prefix = "",
): RegExp | null {
  if (items.length === 0) return null
  const escaped = [...items]
    .sort((left, right) => right.length - left.length)
    .map((item) => item.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])${prefix}(?:${escaped.join("|")})(?![\\p{L}\\p{N}_])`,
    flags,
  )
}

/**
 * True for a login or a name that is also a common word or a literal of
 * code: a word of two letters (a language code such as `bg`, a unit), or a
 * word of `COMMON_WORDS`. The scrub does not replace it in free text.
 */
const isCommonWord = (name: string) =>
  /^[\p{L}\p{N}]{2}$/u.test(name) || COMMON_WORDS.has(name.toLowerCase())

/*
 * The literals of code and data, and the common English words that people
 * use as a login or a first name. A real GitHub account has each of the
 * first ones (`null`, `ghost`, `undefined`, …).
 */
const COMMON_WORDS = new Set(
  `null nil none undefined nan true false void ghost anonymous unknown someone nobody
  admin administrator root user users guest test tests testing demo example sample
  bot bots system default public private static const final class object array string
  number boolean integer float double char byte list dict map set type types value values
  error errors warning debug info trace log logs data file files path name names code
  main master dev devel develop release stable beta alpha next latest todo fixme
  hello world help home mail email chat message topic stream channel server client
  mobile desktop web api app apps docs doc design issue issues bug bugs feature fix
  change update build start stop open close link image video audio note notes
  black white green red blue gray grey dark light night day week month year time date
  will may june april august mark rose grace hope joy faith summer winter
  jack frank bill art max ray dean sky star river stone wood king queen
  python java rust ruby perl swift kotlin dart go node react linux docker
  the and for are but not you all any can had her was one our out get has him his how
  man new now old see two way who did its let put say she too use yes no ok id ui ux
  url uri css html http json yaml xml sql cli ssh git npm pip src lib bin tmp env cfg
  ops ios mac win cpu gpu ram abc xyz foo bar baz qux`.split(/\s+/),
)
