When search is cancelled, focus used to jump to the message list even if search started from the left or right panel. Remember which column had focus when search starts and restore it on Esc.

Tested by starting search from the left and right panels, pressing Esc, and checking that focus returned to the same panel.

Saving focus_position on SEARCH_MESSAGES and restoring it from MessageSearchBox reads clean. One thought: column_before_search never gets reset after restoring, so maybe set it back to 1 inside restore_column_after_search so a stale value can't leak into a later Esc.

I've reset column_before_search to 1 in restore_column_after_search, extended the test to check it, and removed the "Tests added." line from the commit message.

Tiny optional thing: the saved column is only cleared on Esc, not after running a search with Enter, but the next / overwrites it so it can't actually leak.

What earlier work and discussion led to this change, and what is still open about refocusing after search?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
