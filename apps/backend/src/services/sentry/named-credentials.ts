/**
 * One line of machine text without the credentials that have a name: one rule
 * for each header, object key, and setting. When a credential word stands in
 * the five words before a separator (`Invalid API key provided: x`), the rest
 * of the line goes. The rule does not look for the end of the value or for its
 * form, because each language prints a header or a map in its own way.
 *
 * It removes too much: `Unexpected token: punc` loses `punc`, and `Password
 * reset: it fails` loses `it fails`. That is right for the title of an error,
 * and wrong for the text of a person ("API key: open Settings"), so the rule is
 * not in the shared `customer-text.ts`.
 *
 * The separator is `:`, `=`, or `>` (`=>`, `->`, an XML tag), and a comma only
 * after a closing quote (`('Cookie', 'x')`): "Unexpected token, expected" and
 * "Unexpected token '<'" stay.
 *
 * `Bearer <value>` needs no separator. It goes when the value has 16
 * characters or more, or a digit: "bearer token" stays.
 *
 * Not covered: a credential with no such name and separator before it
 * (`password is x`, a value alone), a name that is not in the list, and encoded
 * text (percent, base64, HTML entities).
 */
export function withoutNamedCredentials(line: string): string {
  // A short word can be part of a normal word or phrase ("pass rate"), so it
  // counts only as the last part of the name, directly before the separator.
  const credentialWord =
    /authori[sz]ation|cookie|token|secret|passw|passphrase|credential|signature|jwt|(?:api|access|client|private)[-_. ]?key|(?:auth|sig|pwd|(?<![a-z\d])pass)$/i
  // Each word is whole (the lookahead), so a long run of `-` is read once.
  const names =
    /(?<![\w.-])((?:[\w.-]+ ){0,4}[\w.-]+)(?![\w.-])(?:\\*["']\]?\s*,|(?:\\*["'])?\]?\s*(?:[-=]*>|[:=]))\s*(?=\S)/g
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
