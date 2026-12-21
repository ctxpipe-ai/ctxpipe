---
"@ctxpipe/aws-cdk": patch
---

improvement: **Models:** Each model call that goes through OpenRouter goes only to endpoints with zero data retention and no data collection. A model with no such endpoint fails. `MODEL_PROVIDER_ALLOWLIST` (AWS CDK: `modelProvider.providerAllowlist`) limits these calls to the OpenRouter providers that you name. A decision provider that is not OpenRouter (OpenAI or Gemini) gets the Workspace text under its own data terms.
