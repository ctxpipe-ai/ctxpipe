`gitlab-ctl registry-database import` now passes `--log-directory` to the registry, so the detailed import log (`<timestamp>-registry-import.log`) is written to `registry['log_directory']` (default `/var/log/gitlab/registry`) instead of the registry data directory (`/var/opt/gitlab/registry`, the working directory since an earlier change).

The registry has supported `--log-directory` since a commit included in the bundled `v4.43.0-gitlab`.

Backwards compatibility: no existing option is removed or changed. `--log-to-stdout` behaves as before and no log directory is passed with it. The log directory is only used when it exists and is writable by the registry user; otherwise the command prints a warning and the registry keeps writing the log to the registry data directory. A new `--log-directory DIR` option lets admins choose the location explicitly. `registry['log_directory']` is added to the public node attributes so custom log paths are respected.

Out of scope: rotation. svlogd does not rotate these one-off timestamped files. Imports are rare, so this is left for a follow-up if needed. Docs: the import docs should mention the log location and the new option.

Why was the import log ending up in the registry data directory in the first place, what was the intended logging convention, and what is still left open?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
