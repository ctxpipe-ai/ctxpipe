/** A name that holds one of these words names a credential. */
const credentialWord =
  /authori[sz]ation|cookie|token|secret|passw|passphrase|credential|signature|jwt|(?:api|access|client|private)[-_. ]?key|(?:auth|sig|pwd)$/i

/**
 * One line of machine text without the credentials that have a name: one rule
 * for each header, object key, and setting. When a name holds a credential
 * word and a separator follows it, the rest of the line goes. The rule does
 * not look for the end of the value or for its form, because each language
 * prints a header or a map in its own way.
 *
 * It removes too much: `Unexpected token: punc` loses `punc`. That is right for
 * the title of an error, and wrong for the text of a person ("API key: open
 * Settings"), so the rule is not in the shared `customer-text.ts`.
 *
 * The separator is `:`, `=`, or `>` (`=>`, `->`, an XML tag), and a comma only
 * after a closing quote (`('Cookie', 'x')`): "Unexpected token, expected" and
 * "Unexpected token '<'" stay.
 *
 * `Bearer <value>` needs no separator. It goes when the value has 16
 * characters or more, or a digit: "bearer token" stays.
 *
 * Not covered: a credential with no name and separator before it (`password is
 * x`, a value alone), a name that is not in the list, and encoded text
 * (percent, base64, HTML entities).
 */
export function withoutNamedCredentials(line: string): string {
  // The name can have a second word: `API key`. The name is whole (the
  // lookahead), so a long run of `-` is read once.
  const names =
    /(?<![\w.-])([\w.-]+(?: key)?)(?![\w.-])(?:\\*["']\]?\s*,|(?:\\*["'])?\]?\s*(?:[-=]*>|[:=]))\s*(?=\S)/gi
  for (const match of line.matchAll(names))
    if (credentialWord.test(match[1] ?? "")) {
      line = `${line.slice(0, match.index + match[0].length)}[removed]`
      break
    }
  return line.replace(
    /\b(bearer\s+)(?:[^\s"']{16,}|(?=\S*\d)[^\s"']+)/gi,
    "$1[removed]",
  )
}
