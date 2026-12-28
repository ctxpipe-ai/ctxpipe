/**
 * A text without the email addresses in it, for example the one of a
 * `Co-authored-by` line. An SSH clone URL (`git@gitlab.com:acme/web.git`)
 * stays.
 */
export function withoutEmails(text: string): string {
  return text.replace(
    /(?<![\w.+%-])(?!git@[\w.-]+:[\w./~-])[\w.+%-]+@(?:[a-z\d-]+\.)+[a-z]{2,}\b/gi,
    "[email address]",
  )
}
