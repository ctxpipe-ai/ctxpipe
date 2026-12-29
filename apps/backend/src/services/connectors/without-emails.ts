import { withoutEmails as withoutAddresses } from "./customer-text.js"

/**
 * A text without the email addresses in it, for example the one of a
 * `Co-authored-by` line. An SSH clone URL (`git@gitlab.com:acme/web.git`)
 * stays.
 */
export function withoutEmails(text: string): string {
  return text
    .split(/((?<![\p{L}\p{M}\p{N}.%+\\-])git@[\w.-]+:[\w./~-]+)/u)
    .map((part, index) =>
      // The odd parts are the clone URLs.
      index % 2 === 1 ? part : withoutAddresses(part, () => "[email address]"),
    )
    .join("")
}
