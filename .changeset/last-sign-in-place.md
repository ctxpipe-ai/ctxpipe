---
"@ctxpipe/aws-cdk": patch
---

feature: Each new session replaces the user's last sign-in record: the time, and the country, city and coordinates (rounded to 0.1 degree) that Cloudflare's location headers give. The operator console reads it in the view `console_read.user_places`. Without these headers, only the time is stored.
