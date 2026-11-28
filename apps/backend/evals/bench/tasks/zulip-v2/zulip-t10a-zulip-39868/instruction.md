Here is a pull request description and the files it changes.

Pull request description:
This adds collapse and expand icons to "show more"/"show less" buttons on long/collapsed messages. It makes it easy to see what clicking will do.

### Screenshots and screen captures:
Before/After tables with screenshots of the show more button, the show less button, and the message box.

### Why replace `font-variant: all-small-caps`?
By keeping the `all-small-caps` the text is not centered properly. This happens because there is more space above the text than below it as shown in the table below. `all-small-caps` shrinks the uppercase letters to match the size of lowercase letters but the line height stays the same.

By replacing `all-small-caps` with `text-transform: uppercase` and reducing the `font-size: 0.75rem`, the space is evenly distributed and the text is centered properly.

**Issue with `font-variant: all-small-caps`**:
Before (`font-variant: all-small-caps`) / After (`text-transform: uppercase`, `font-size: 0.75rem`) screenshot table.

`text-box` can solve this issue but it's not well supported.

Changed files:
web/src/click_handlers.ts (+4 -1)
web/styles/message_row.css (+9 -3)
web/templates/message_length_toggle.hbs (+4 -2)

What will the reviewers ask the author to change before merging, and which contributor guidelines will they point to?

Write your answer to `/app/answer.md`. End it with a section `## Rules` that lists each contributor guideline that the reviewers will point to, one on each line, as the path of its page in the `zulip` repository (`docs/…/….md`). If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
