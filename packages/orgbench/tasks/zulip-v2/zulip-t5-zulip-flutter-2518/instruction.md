Right now on Android, if you read some of the messages in a notification somewhere else (like on web), the notification doesn't change. It only goes away once the latest message is read, and then the whole thing disappears, even if older messages are still unread.

With this change, the notification updates to show only the messages that are still unread, and it doesn't buzz or ring again when it updates.

How it works: the remove path now checks each conversation's notification. If none of its messages were read, leave it alone. If all of them were read, cancel it. If some were read, repost it with the rest, silently, and make tapping it open at the first unread message. If it was posted by an older version of the app (no message IDs or intent URL), keep the old behavior. To make reposting work, I save the intent data URL in the notification's extras, since we can't read a `PendingIntent` back and can't rebuild the narrow from the tag because the topic there is lowercased.

Questions:
- For old notifications that don't have message IDs or the intent URL, I kept the old behavior. Is that OK, or should we just cancel them?
- After this, `kExtraLastMessageId` is only used for those old notifications. Should I remove it in a follow-up?

Why did Android notification removal work the old way in the first place, and what led to this fix?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
