---
"@ctxpipe/aws-cdk": minor
---

feature: **Models:** Before each model call, the backend removes from the text each secret that Kingfisher finds. Each found secret becomes `[REDACTED:<rule id>]`, and the user and password of a URL become `[REDACTED:url-credentials]`. This applies to the chat tiers, the embeddings, the image and decision models, and the OpenAI-compatible routes. Images are not scrubbed, and a secret that Kingfisher does not find goes to the model provider. The two model proxies of the backend convert a PDF file part to text before the call, so no file part goes to the model provider.
