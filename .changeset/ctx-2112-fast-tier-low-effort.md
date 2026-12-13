---
"@ctxpipe/aws-cdk": patch
---

improvement: The model calls with a short answer (conversation title, chat tool judge, knowledge collision, Slack mention intent, and the classify-kind ingest skill, also its purpose text) ask for low reasoning effort when their tier sets a higher effort. This lowers their model cost. The model tier settings do not change.
