---
"@ctxpipe/aws-cdk": minor
---

feature: **Models:** Before each model call, the backend removes secrets from the text with Kingfisher. Each secret becomes `[REDACTED:<rule id>]`, and the user and password of a URL become `[REDACTED:url-credentials]`. This applies to the chat tiers, the embeddings, the image and decision models, and the OpenAI-compatible routes. The two model proxies of the backend convert a PDF file part to text before the call, so no file part goes to the model provider.
