---
"@ctxpipe/aws-cdk": patch
---

improvement: An organization name and a user name have at most 100 characters, on create and on update. An existing longer name stays until someone edits it, and a longer name from a social provider is shortened at sign-up. On hosted ctxpipe, an organization can send 50 invitation emails in a UTC day. A self-hosted deployment has no such limit. The backend adds the table `invitation_email_days`.
