Here is a pull request description and the list of files it changes.

Pull request description:
Adds a channel-level `mandatory_email_notifications` setting for
organization administrators. When enabled, subscribers cannot disable
per-channel email notifications in channel notification settings; the
checkbox is disabled and displays an explanatory tooltip.

The backend enforces mandatory email notifications when determining
whether to send a missed-message email. It also rejects API requests
that attempt to set `email_notifications` to `false` for a channel where
mandatory email notifications are enabled.

Missed-message emails explain how recipients can stop receiving these
notifications: by unsubscribing from the channel, deactivating their
account, or contacting an administrator when channel subscription is
required.

**How changes were tested:**

- `./tools/lint --modified`
- Backend tests covering subscription settings, channel permissions,
  channel creation, notification data, missed-message emails, and soft
  deactivation.
- Frontend tests:
  - `web/tests/stream_data.test.cjs`
  - `web/tests/stream_events.test.cjs`
- Manually verified the disabled email notification checkbox and tooltip.
- Manually verified the missed-message email and mandatory-channel footer
  at `/emails`.
- OpenAPI validation:
  `node tools/check-openapi.ts zerver/openapi/zulip.yaml`

**Screenshots and screen captures:**

Channel settings: mandatory email notifications option for administrators.

Subscribers cannot disable email notifications for a mandatory-email
channel.

### API documentation

The `mandatory_email_notifications` field is documented for the relevant
channel API endpoints. Until the change is merged, its API feature level
is represented by a placeholder.

### API changelog

The API change is recorded in an unmerged changelog fragment.

Changed files:
api_docs/unmerged.d/ (one new changelog fragment)
templates/zerver/emails/missed_message.html
templates/zerver/emails/missed_message.txt
web/src/settings_notifications.ts
web/src/stream_create.ts
web/src/stream_data.ts
web/src/stream_edit.ts
web/src/stream_events.ts
web/src/stream_settings_data.ts
web/src/stream_settings_ui.ts
web/src/stream_types.ts
web/src/stream_ui_updates.ts
web/styles/subscriptions.css
web/templates/settings/notification_settings_checkboxes.hbs
web/templates/settings/stream_specific_notification_row.hbs
web/templates/stream_settings/channel_permissions.hbs
web/templates/stream_settings/stream_settings.hbs
web/templates/stream_settings/stream_settings_checkbox.hbs
web/tests/lib/events.cjs
web/tests/stream_data.test.cjs
web/tests/stream_events.test.cjs
zerver/actions/message_send.py
zerver/actions/streams.py
zerver/lib/email_notifications.py
zerver/lib/event_schema.py
zerver/lib/event_types.py
zerver/lib/notification_data.py
zerver/lib/stream_subscription.py
zerver/lib/streams.py
zerver/lib/subscription_info.py
zerver/lib/types.py
zerver/migrations/0812_stream_mandatory_email_notifications.py
zerver/models/streams.py
zerver/openapi/zulip.yaml
zerver/tests/test_channel_creation.py
zerver/tests/test_channel_permissions.py
zerver/tests/test_email_mirror.py
zerver/tests/test_events.py
zerver/tests/test_message_move_stream.py
zerver/tests/test_message_notification_emails.py
zerver/tests/test_message_send.py
zerver/tests/test_notification_data.py
zerver/tests/test_soft_deactivation.py
zerver/tests/test_subs.py
zerver/tests/test_subscription_settings.py
zerver/views/streams.py

What will the reviewers ask the author to change before this is merged, and which contributor guidelines will they point to?

Write your answer to `/app/answer.md`. End it with a section `## Rules` that lists each contributor guideline that the reviewers will point to, one on each line, as the path of its page in the `zulip` repository (`docs/…/….md`). If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
