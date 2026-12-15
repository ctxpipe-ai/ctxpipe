---
"@ctxpipe/aws-cdk": patch
---

improvement: The operator console also gets the place of a user who stays signed in. When a browser request extends a session (at most once a day for each session), the backend replaces the user's place and sets the new column `place_recorded_at` of `console_read.user_places`. `signed_in_at` stays the time of the last sign-in, and it is null for a user with no recorded sign-in.
