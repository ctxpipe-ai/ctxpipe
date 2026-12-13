Previously, Zulip's wildcard mention permission was controlled solely by the realm-level `can_mention_many_users_group` setting. There was no way to grant the permission to a wider set of users in a specific channel without changing the org-wide default.

This adds a channel-level `can_mention_many_users_group` permission that channel administrators can use to expand wildcard mention access in individual channels. The channel-level setting uses OR logic: a user permitted by either the realm-level or channel-level setting may use wildcard mentions. It can only expand permissions -> it cannot restrict users already permitted at the realm level.

The implementation follows the same pattern as other channel group permission settings (e.g. `can_send_message_group`):

- Three migrations: add the nullable FK → backfill `role:nobody` → make non-nullable. The `role:nobody` default means existing behavior is fully preserved for all existing channels.
- The field is exposed in stream, subscription, and never-subscribed objects, and accepted by the subscribe, create-channel, and update-stream endpoints.
- Backend enforcement is added to both the send-message and update-message paths.
- The frontend compose validation now checks the channel-level setting alongside the realm-level setting.
- The permission widget appears in the Messaging permissions section of channel settings.

Why is the channel-level wildcard mention setting designed this way, and how does it relate to the earlier ideas for a per-channel setting?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
