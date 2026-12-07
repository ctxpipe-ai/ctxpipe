## What does this MR do?

Follow-up to an earlier merged MR, which quoted seven operator-set string values in the `gitlab.yml` template. The remaining ten string-valued, operator-settable keys in the same template are still rendered as bare, unquoted ERB interpolations. Rails re-parses the rendered `gitlab.yml` with Psych, so a value that looks numeric or boolean (an all-digit name, `0755`, `12:34`, `yes`, ...) is read back as `Integer` or `Boolean` instead of `String`.

This MR wraps the remaining interpolations in the existing `quote()` helper, exactly as the earlier MR did. The keys are: `gitlab.email_display_name`, `gitlab.email_subject_suffix`, `uploads.base_dir`, `registry.issuer`, `sentry.environment`, `geo.node_name`, `feature_flags.unleash.app_name`, `kerberos.service_principal_name`, `backup.pg_schema`, `backup.upload.storage_class`.

All ten keys default to `nil`, and `quote(nil)` returns `nil`, so the rendered output for defaults is byte-for-byte unchanged.

What earlier problem led to this follow-up, and what actually breaks when one of these values is silently coerced?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
