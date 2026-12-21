---
"@ctxpipe/aws-cdk": patch
---

improvement: **Models:** Each model call through OpenRouter goes only to endpoints with zero data retention and no data collection, and a model with no such endpoint fails. A call to another provider follows the data terms of that provider. `MODEL_PROVIDER_ALLOWLIST` (AWS CDK: `modelProvider.providerAllowlist`) limits the calls through OpenRouter to the providers that you name.
