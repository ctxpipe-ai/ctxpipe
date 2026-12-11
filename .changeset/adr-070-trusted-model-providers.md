---
"@ctxpipe/aws-cdk": patch
---

improvement: **Models:** When the model provider is OpenRouter, each model call goes only to endpoints with zero data retention and no data collection, and a model with no such endpoint fails. `MODEL_PROVIDER_ALLOWLIST` (AWS CDK: `modelProvider.providerAllowlist`) limits these calls to the OpenRouter providers that you name.
