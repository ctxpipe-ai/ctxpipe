Adds `zulip-icon-expand` to the "Show more" button and `zulip-icon-collapse` to the "Show less" button, so it's clear at a glance what clicking will do.

Fixes the issue about adding icons to these buttons.

I followed the pattern in `show_inactive_or_muted_channels.hbs`, which already pairs these two icons with a text label.

One thing worth flagging: the obvious way to place an icon beside text is to make the button a flex container, but `.message_length_toggle` is `width: 100%` with `text-overflow: ellipsis`, and `text-overflow` doesn't apply to anonymous flex items — so flex would silently break truncation for longer translated labels. I aligned the icon inline with `vertical-align` instead.

**How changes were tested:**

Ran the dev server, posted a long message in #devel to get both states, and checked light and dark mode. The icon inherits `currentColor`, so dark mode needed no extra CSS. `./tools/lint` and `./tools/test-js-with-node` both pass.

Have you looked at the ongoing discussion around this issue, that was initiated by the author of another PR?

No, I hadn't. I should have checked for open PRs on this issue before starting, and I didnt. I have read the thread now. Another PR is further along than mine, and it also fixes the click target on the icon, which mine doesn't. I'd assumed this change was purely presentational. It isn't. With the alignment still being worked out in #design, a third PR here doesn't help anyone. I'm closing this one.

Why is this icon change for the show more/less buttons still not settled, and what is still open about it?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
