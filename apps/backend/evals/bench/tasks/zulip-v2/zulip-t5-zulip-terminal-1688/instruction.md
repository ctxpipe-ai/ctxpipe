Right now, ZT shows `EDITED` next to any message that was changed after it was sent. This includes messages that were only moved to another topic or stream, where the text did not change. That is confusing, because it looks like someone changed what the message says.

This PR shows `MOVED` for messages that were moved but not edited, like the web app does. If a message was both edited and moved, it still shows `EDITED`.

How it works:
- Since Zulip 10.0 (feature level 365), the server sends `last_moved_timestamp` on moved messages, and sends `last_edit_timestamp` only when the text was edited. As the issue asks, this PR uses these two fields and does not look through `edit_history`.
- Older servers never send `last_moved_timestamp`, and they also set `last_edit_timestamp` when a message is moved. So on older servers, moved messages still show `EDITED`, the same as today. No version check is needed.
- For changes made while ZT is open (`update_message` events):
  - a text change marks that message as edited
  - a move marks all the moved messages as moved
  - only resolving or unresolving a topic marks nothing.

Outstanding aspect(s)
- If a message is moved to another stream while ZT is open, it is now marked as moved, but ZT does not redraw it, so the label only shows after the message is drawn again. ZT does not handle moves between streams yet. I did not redraw it here, because then it would show `MOVED` under the old stream name.
- On servers older than 10.0, messages moved before ZT starts show `EDITED`, but messages moved while ZT is open show `MOVED`, because the event tells us what changed. Is that OK?

Why does ZT not redraw a message moved between streams while it is open, and what earlier work and open issues is that tied to?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
