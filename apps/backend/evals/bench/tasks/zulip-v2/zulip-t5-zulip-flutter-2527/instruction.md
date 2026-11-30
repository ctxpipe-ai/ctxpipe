Continues the work from an earlier PR, rebased onto current `main` with a fix for the CI test failure and remaining review feedback:

- **Fixed the New DM sheet test failure**: `_NewDmUserListItem` renders user names and pronouns inside a `Text.rich` widget containing a `WidgetSpan` (`UserStatusEmoji.asWidgetSpan`). Replaced `find.textContaining('(he/him)')` and `find.textContaining('(')` with exact `findText('User One (he/him)', includePlaceholders: false)` and `findText('User One', includePlaceholders: false)` checks (matching `findUserTile` in the New DM sheet test and addressing the review comment on the earlier PR).
- **Removed redundant empty-string test**: Removed the `'no pronouns when field is empty'` widget test and replaced it with `'no pronouns when user has no profile data for field'`, matching the server's `CustomProfileFieldValue` behavior discussed in the earlier PR.

Why does pronoun display work this way, including the empty-field case and its showing up in the New DM list, and what earlier decisions led to it?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
